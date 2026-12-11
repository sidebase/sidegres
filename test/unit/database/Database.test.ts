import type { InjectedInstance, PGliteInstance } from '../../../src/database/index.ts'
import type { Logger } from '../../../src/logger.ts'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database, LOCK_WARN_MS, lowDiskSpace, WAL_FLUSH_INTERVAL_MS } from '../../../src/database/index.ts'
import { closeStatement, errorResponse, hasErrorResponse, readFinalStatus, readyForQuery, simpleQuery, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { bindAndExecute, functionCall, parse } from '../../helpers/wire.ts'

const opened: Database[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

function recordingLogger() {
  const lines: string[] = []
  const record = (message: string) => {
    lines.push(message)
  }
  const logger: Logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
  }
  return { logger, lines }
}

function open(instance: PGliteInstance | InjectedInstance, options: { backgroundTasks?: boolean, clock?: FakeClock, logger?: Logger } = {}) {
  const clock = options.clock ?? new FakeClock()
  const database = new Database(instance, {
    options: { borrowAfterMs: 1000, backgroundTasks: options.backgroundTasks ?? false },
    logger: options.logger ?? recordingLogger().logger,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  opened.push(database)
  return database
}

function dataRowText(response: Buffer) {
  return response.toString('latin1')
}

describe('database', () => {
  it('returns a copy of each response that survives the next call', async () => {
    const instance = await createPGlite()
    const stream = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    const raw = vi.spyOn(instance.pglite, 'execProtocolRaw')
    const database = open(instance)
    const first = await database.query(`SELECT 'first-value' AS v`)
    const second = await database.query(`SELECT 'other-value' AS v`)
    expect(dataRowText(first)).toContain('first-value')
    expect(dataRowText(second)).toContain('other-value')
    expect(readFinalStatus(first)).toBe(TransactionStatus.Idle)
    expect(stream).toHaveBeenCalledTimes(2)
    expect(raw).not.toHaveBeenCalled()
  })

  it('copies and joins streamed chunks even when the engine reuses their backing memory', async () => {
    const instance = await createPGlite()
    const expected = readyForQuery(TransactionStatus.Idle)
    vi.spyOn(instance.pglite, 'execProtocolRawStream').mockImplementationOnce(async (_message, { onRawData }) => {
      const scratch = Buffer.from(expected.subarray(0, 3))
      onRawData(scratch)
      scratch.set(expected.subarray(3))
      onRawData(scratch)
      scratch.fill(0)
    })
    const database = open(instance)
    await expect(database.query('SELECT 1')).resolves.toEqual(expected)
  })

  it('streams Postgres notices and SQL errors as wire responses', async () => {
    const database = open(await createPGlite())
    const response = await database.query(`DO $$ BEGIN RAISE NOTICE 'wire notice'; END $$; SELECT 1 / 0`)
    expect(response.toString('latin1', 0, 1)).toBe('N')
    expect(dataRowText(response)).toContain('wire notice')
    expect(hasErrorResponse(response)).toBe(true)
    expect(readFinalStatus(response)).toBe(TransactionStatus.Idle)
  })

  it('copies the raw response from an injected engine without requiring streaming', async () => {
    const bytes = readyForQuery(TransactionStatus.Idle)
    const execProtocolRaw = vi.fn(async () => bytes)
    const database = open({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw,
        close: async () => {},
      },
      sessionResetSql: '',
      synchronousCommit: true,
    })
    const response = await database.query('SELECT 1')
    bytes.fill(0)
    expect(response).toEqual(readyForQuery(TransactionStatus.Idle))
    expect(execProtocolRaw).toHaveBeenCalledWith(simpleQuery('SELECT 1'), { syncToFs: false })
  })

  it('reports an exited engine once, then fails every call without touching it', async () => {
    // Emscripten's ExitStatus: not an Error.
    const exitStatus = { name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }
    const execProtocolRaw = vi.fn(async () => {
      throw exitStatus
    })
    const close = vi.fn(async () => {})
    const onEngineExit = vi.fn()
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw,
        close,
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      onEngineExit,
    })
    await expect(database.query('SELECT 1')).rejects.toBe(exitStatus)
    expect(onEngineExit).toHaveBeenCalledOnce()
    expect(onEngineExit).toHaveBeenCalledWith(expect.objectContaining({
      code: 'PGLITE_EXITED',
      message: expect.stringContaining('exit status 1'),
    }), 'exit')
    await expect(database.query('SELECT 1')).rejects.toMatchObject({ code: 'PGLITE_EXITED' })
    expect(execProtocolRaw).toHaveBeenCalledOnce()
    expect(onEngineExit).toHaveBeenCalledOnce()
    await database.close()
    expect(close).not.toHaveBeenCalled()
  })

  it('close waits for an engine recover is opening, and closes it, before the lease may go', async () => {
    // Emscripten's ExitStatus: not an Error.
    const exitStatus = { name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw: async () => {
          throw exitStatus
        },
        close: async () => {},
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      onEngineExit: () => {},
    })
    await expect(database.query('SELECT 1')).rejects.toMatchObject({ name: 'ExitStatus' })
    const replacement = await createPGlite()
    const closeReplacement = vi.spyOn(replacement.pglite, 'close')
    let open = () => {}
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    const recovering = database.recover(async () => {
      await gate
      return replacement
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    let closed = false
    const closing = database.close().then(() => {
      closed = true
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closed).toBe(false)
    open()
    await closing
    expect(closeReplacement).toHaveBeenCalledOnce()
    await expect(recovering).rejects.toMatchObject({ code: 'INTERNAL_ERROR' })
  })

  it('treats an empty answer to a query as an exited engine (PGlite swallows some exits)', async () => {
    const onEngineExit = vi.fn()
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw: async () => new Uint8Array(),
        close: async () => {},
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      onEngineExit,
    })
    // A Flush gets no answer of its own.
    await expect(database.exec(Buffer.from([0x48, 0, 0, 0, 4]))).resolves.toHaveLength(0)
    expect(onEngineExit).not.toHaveBeenCalled()
    await expect(database.query('SELECT 1')).rejects.toMatchObject({
      code: 'PGLITE_EXITED',
      message: expect.stringMatching(/^PGlite stopped;/),
    })
    expect(onEngineExit).toHaveBeenCalledOnce()
    expect(onEngineExit).toHaveBeenCalledWith(expect.objectContaining({ code: 'PGLITE_EXITED' }), 'lostAnswer')
    await database.close()
  })

  it('answers an Execute whose answer stops after its DataRows with 54001, without ReadyForQuery', async () => {
    const real = await createPGlite()
    let truncate = false
    const execProtocolRaw = async (message: Uint8Array) => {
      const answer = Buffer.from(await real.pglite.execProtocolRaw(message, { syncToFs: false }))
      if (!truncate || message[0] !== 0x45)
        return answer
      truncate = false
      // As if the stack ran out after the rows: no CommandComplete.
      return answer.subarray(0, answer.lastIndexOf(Buffer.from([0x43, 0, 0, 0])))
    }
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw,
        close: async () => real.pglite.close(),
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
    })
    opened.push(database)
    const frame = (type: string, body: Buffer) => {
      const length = Buffer.alloc(4)
      length.writeInt32BE(body.length + 4)
      return Buffer.concat([
        Buffer.from(type),
        length,
        body,
      ])
    }
    const sql = Buffer.from('select x from generate_series(1, 3) x\0')
    await database.exec(frame('P', Buffer.concat([
      Buffer.from('\0'),
      sql,
      Buffer.from([0, 0]),
    ])))
    await database.exec(frame('B', Buffer.from([0, 0, 0, 0, 0, 0, 0, 0])))
    truncate = true
    const executed = await database.exec(frame('E', Buffer.from([0, 0, 0, 0, 0])))
    expect(executed.toString('latin1')).toContain('ran out of stack')
    expect(executed.filter(byte => byte === 0x44).length).toBeGreaterThanOrEqual(3)
    expect(readFinalStatus(executed)).toBeNull()
    // The caller skips the rest of the batch to its Sync.
    expect(readFinalStatus(await database.exec(frame('S', Buffer.alloc(0))))).toBe(TransactionStatus.Idle)
    expect(dataRowText(await database.query('select 7 as seven'))).toContain('7')
  })

  it('counts the stack overflows of an engine and reports reaching the limit once', { timeout: 60_000 }, async () => {
    const { logger, lines } = recordingLogger()
    const onStackOverflows = vi.fn()
    const database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 1000, backgroundTasks: false, stackOverflowLimit: 2 },
      logger,
      onStackOverflows,
    })
    opened.push(database)
    const deep = simpleQuery(`select '${'['.repeat(100_000)}${']'.repeat(100_000)}'::jsonb`)
    for (const _ of [1, 2, 3])
      expect((await database.exec(deep)).toString('latin1')).toContain('ran out of stack')
    expect(onStackOverflows).toHaveBeenCalledOnce()
    expect(lines.filter(line => line.includes('ran out of stack and failed with 54001'))).toEqual([
      expect.stringContaining('(1 since'),
      expect.stringContaining('(2 since'),
      expect.stringContaining('(3 since'),
    ])
    expect(dataRowText(await database.query('select 7 as seven'))).toContain('7')
  })

  it('answers a FunctionCall PGlite answered with nothing with 54001 and ReadyForQuery, like a query', async () => {
    const real = await createPGlite()
    const execProtocolRaw = async (message: Uint8Array) => message[0] === 0x46
      ? new Uint8Array()
      : real.pglite.execProtocolRaw(message, { syncToFs: false })
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw,
        close: async () => real.pglite.close(),
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
    })
    opened.push(database)
    // 177: int4pl
    const answer = await database.exec(functionCall(177, ['2', '3']))
    expect(answer.toString('latin1')).toContain('ran out of stack')
    expect(readFinalStatus(answer)).toBe(TransactionStatus.Idle)
    expect(dataRowText(await database.query('select 7 as seven'))).toContain('7')
  })

  it('names a full disk as the likely cause of an engine exit', async () => {
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw: async () => new Uint8Array(),
        close: async () => {},
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      explainExit: () => {
        const text = lowDiskSpace('/data', 64, () => ({ bavail: 3, bsize: 4 }))
        return text === null
          ? null
          : { text, sqlState: '53100' }
      },
    })
    await expect(database.query('SELECT 1')).rejects.toMatchObject({
      code: 'PGLITE_EXITED',
      message: 'PGlite stopped; the disk holding /data is full (0 MB free)',
      details: { sqlState: '53100' },
    })
    expect(lowDiskSpace('/data', 64, () => ({ bavail: 100, bsize: 4 }))).toBeNull()
    expect(lowDiskSpace('/data', 64, () => {
      throw new Error('ENOENT')
    })).toBeNull()
    await database.close()
  })

  it('fails a call whose engine throws ENOSPC, releases nothing it did not take and serves the next one', async () => {
    const real = await createPGlite()
    let fail = true
    const database = new Database({
      injected: true,
      pglite: {
        closed: false,
        query: async () => ({ rows: [] }),
        exec: async () => {},
        execProtocolRaw: async (message: Uint8Array) => {
          if (fail) {
            fail = false
            throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
          }
          return real.pglite.execProtocolRaw(message, { syncToFs: false })
        },
        close: async () => real.pglite.close(),
      },
      sessionResetSql: '',
      synchronousCommit: true,
    }, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
    })
    opened.push(database)
    await expect(database.query('SELECT 1')).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(database.lock.status().owner).toBeNull()
    expect(readFinalStatus(await database.query('SELECT 2'))).toBe(TransactionStatus.Idle)
  })

  it('computes the session reset SQL per createPGlite call', async () => {
    const off = await createPGlite()
    const on = await createPGlite({ synchronousCommit: true })
    const databaseOff = open(off)
    const databaseOn = open(on)
    expect(databaseOff.sessionResetSql).toContain('SET synchronous_commit TO off')
    expect(databaseOn.sessionResetSql).toContain('SET synchronous_commit TO on')
    expect(databaseOff.sessionResetSql).toMatch(/^SET SESSION AUTHORIZATION postgres; RESET ALL; SET search_path TO .*public/)
  })

  it('restores search_path and synchronous_commit on session reset', async () => {
    const instance = await createPGlite()
    const database = open(instance)
    await database.query(`SET search_path TO ''; SET synchronous_commit TO on`)
    await database.resetSession()
    const { rows } = await instance.pglite.query<{ search_path: string }>('SHOW search_path')
    expect(rows[0]?.search_path).toContain('public')
    const sync = await instance.pglite.query<{ synchronous_commit: string }>('SHOW synchronous_commit')
    expect(sync.rows[0]?.synchronous_commit).toBe('off')
  })

  it('flushes the WAL every second when synchronous commit is off and something ran', async () => {
    const clock = new FakeClock()
    const instance = await createPGlite()
    const spy = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    const database = open(instance, { backgroundTasks: true, clock })
    const flushCalls = () => spy.mock.calls.filter(([message]) => Buffer.from(message).toString().includes('pg_logical_emit_message(false, \'pglite\', \'flush\', true)')).length

    clock.advance(WAL_FLUSH_INTERVAL_MS)
    expect(flushCalls()).toBe(0)

    await database.query('CREATE TABLE t (id int)')
    clock.advance(WAL_FLUSH_INTERVAL_MS - 1)
    expect(flushCalls()).toBe(0)
    clock.advance(1)
    await vi.waitFor(() => expect(flushCalls()).toBe(1))
    await vi.waitFor(() => expect(database.lock.owner).toBeNull())

    clock.advance(WAL_FLUSH_INTERVAL_MS)
    await Promise.resolve()
    expect(flushCalls()).toBe(1)
  })

  it('schedules no WAL flush with synchronous commit on, and none without background tasks', async () => {
    const clockOn = new FakeClock()
    open(await createPGlite({ synchronousCommit: true }), { backgroundTasks: true, clock: clockOn })
    expect(clockOn.pending).toBe(1)

    const clockShadow = new FakeClock()
    open(await createPGlite(), { clock: clockShadow })
    expect(clockShadow.pending).toBe(0)
  })

  it.each(['rejected call', 'Postgres error'])('retries a WAL flush after a %s without another query', async (failure) => {
    const clock = new FakeClock()
    const { logger, lines } = recordingLogger()
    const instance = await createPGlite()
    const database = open(instance, { backgroundTasks: true, clock, logger })
    await database.query('CREATE TABLE t (id int)')
    const flush = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    if (failure === 'rejected call') {
      flush.mockRejectedValueOnce(new Error('flush failed'))
    }
    else {
      flush.mockImplementationOnce(async (_message, { onRawData }) => {
        onRawData(errorResponse('flush failed'))
        onRawData(readyForQuery(TransactionStatus.Idle))
      })
    }

    clock.advance(WAL_FLUSH_INTERVAL_MS)
    await vi.waitFor(() => expect(lines).toEqual(['WAL flush failed:']))
    clock.advance(WAL_FLUSH_INTERVAL_MS)
    await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(database.lock.owner).toBeNull())
    clock.advance(WAL_FLUSH_INTERVAL_MS)
    await Promise.resolve()
    expect(flush).toHaveBeenCalledTimes(2)
    expect(lines).toHaveLength(1)
  })

  it('warns about a long hold, counting only waiting connections', async () => {
    const clock = new FakeClock()
    const { logger, lines } = recordingLogger()
    const database = open(await createPGlite({ synchronousCommit: true }), { backgroundTasks: true, clock, logger })
    const owner = { id: 1, kind: 'connection' as const, lastSql: 'BEGIN' }
    const waiter = { id: 2, kind: 'connection' as const, lastSql: 'SELECT 1' }
    await database.lock.acquire(owner)
    void database.lock.acquire(waiter)
    void database.runInternal('transfer', async () => {})

    clock.advance(LOCK_WARN_MS)
    expect(lines).toEqual([])
    clock.advance(LOCK_WARN_MS)
    expect(lines).toEqual(['[#1] holds the database for 20s (open transaction or long query), 1 connection(s) waiting'])
  })

  it('runs internal owners one after another with their kind as owner', async () => {
    const database = open(await createPGlite())
    const order: string[] = []
    const first = Promise.withResolvers<void>()
    const a = database.runInternal('transfer', async () => {
      order.push(`a:${database.lock.owner?.kind}`)
      await first.promise
      order.push('a:end')
    })
    const b = database.runInternal('transfer', async () => {
      order.push('b')
    })
    await vi.waitFor(() => expect(order).toEqual(['a:transfer']))
    first.resolve()
    await Promise.all([a, b])
    expect(order).toEqual(['a:transfer', 'a:end', 'b'])
    expect(database.lock.owner).toBeNull()
  })

  it('keeps the previous instance attached when its close fails during replacement', async () => {
    const instance = await createPGlite()
    const database = open(instance)
    vi.spyOn(instance.pglite, 'close').mockRejectedValueOnce(new Error('close failed'))
    const replacement = vi.fn(async () => instance)

    await expect(database.runInternal('transfer', () => database.replaceInstance(replacement))).rejects.toThrow('close failed')
    expect(replacement).not.toHaveBeenCalled()
    expect(database.hasInstance).toBe(true)
    expect(instance.pglite.closed).toBe(false)
  })

  it('never lends the session of an internal owner', async () => {
    const clock = new FakeClock()
    const database = open(await createPGlite(), { clock })
    const done = Promise.withResolvers<void>()
    const internal = database.runInternal('transfer', () => done.promise)
    await vi.waitFor(() => expect(database.lock.owner?.kind).toBe('transfer'))
    database.lock.markOwnerIdleInTransaction()
    let mode: string | null = null
    const waiter = database.lock.acquire({ id: 5, kind: 'connection', lastSql: 'SELECT 1' }, { mayBorrow: true }).then((granted) => {
      mode = granted
    })
    clock.advance(10_000)
    await Promise.resolve()
    expect(mode).toBeNull()
    done.resolve()
    await internal
    await waiter
    expect(mode).toBe('owned')
  })

  it('stops its timers on close so the process can exit', async () => {
    const clock = new FakeClock()
    const database = new Database(await createPGlite(), {
      options: { borrowAfterMs: 1000, backgroundTasks: true },
      logger: recordingLogger().logger,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    })
    expect(clock.pending).toBe(2)
    await database.lock.acquire({ id: 1, kind: 'connection', lastSql: 'BEGIN' })
    database.lock.markOwnerIdleInTransaction()
    void database.lock.acquire({ id: 2, kind: 'connection', lastSql: 'SELECT 1' }, { mayBorrow: true })
    expect(clock.pending).toBe(3)
    await database.close()
    expect(clock.pending).toBe(0)

    const script = fileURLToPath(new URL('./fixtures/closeAndExit.ts', import.meta.url))
    await expect(promisify(execFile)(process.execPath, [script], { timeout: 20_000 })).resolves.toBeDefined()
  })
})

describe('database: session settings per lock owner', () => {
  it('an engine exit during a session switch reaches the exit handling and fails the message', async () => {
    const instance = await createPGlite()
    const onEngineExit = vi.fn()
    const database = new Database(instance, {
      options: { borrowAfterMs: 1000, backgroundTasks: false },
      logger: recordingLogger().logger,
      onEngineExit,
    })
    opened.push(database)
    const a = { id: 1, kind: 'connection' as const, lastSql: '' }
    const b = { id: 2, kind: 'connection' as const, lastSql: '' }
    async function turn(owner: typeof a, sql: string) {
      await database.lock.acquire(owner)
      try {
        return await database.query(sql)
      }
      finally {
        database.lock.release(owner)
      }
    }
    await turn(a, `SET TimeZone = 'Asia/Tokyo'`)
    const exitStatus = { name: 'ExitStatus', message: 'Program terminated with exit(1)', status: 1 }
    const stream = vi.spyOn(instance.pglite, 'execProtocolRawStream').mockImplementation(async () => {
      throw exitStatus
    })
    await expect(turn(b, 'SELECT 1')).rejects.toBe(exitStatus)
    expect(onEngineExit).toHaveBeenCalledWith(expect.objectContaining({ code: 'PGLITE_EXITED' }), 'exit')
    // Only the switch's own query reached the engine, not the client message.
    expect(stream).toHaveBeenCalledOnce()
    stream.mockRestore()
  })

  it('tracks setting-changing statements normally again once those past the registry are closed', { timeout: 60_000 }, async () => {
    const instance = await createPGlite()
    const database = open(instance)
    const a = { id: 1, kind: 'connection' as const, lastSql: '' }
    const b = { id: 2, kind: 'connection' as const, lastSql: '' }
    const names = Array.from({ length: 4100 }, (_, index) => `c1_r14f${index}`)
    await database.lock.acquire(a)
    for (const name of names)
      await database.exec(parse(name, `SET app.r14f${names.indexOf(name) % 50} = '1'`))
    await database.exec(sync())
    // What the disconnect cleanup sends: a Close per statement.
    for (const name of names)
      await database.exec(closeStatement(name))
    await database.exec(sync())
    database.lock.release(a)

    async function turn(owner: typeof a, message: Buffer) {
      await database.lock.acquire(owner)
      try {
        return await database.exec(message)
      }
      finally {
        database.lock.release(owner)
      }
    }
    await turn(b, Buffer.concat([
      parse('c2_s', `SET app.r14 = 'b'`),
      sync(),
    ]))
    await turn(b, Buffer.concat([
      bindAndExecute('c2_s'),
      sync(),
    ]))
    const stream = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    await turn(a, simpleQuery('SELECT 1'))
    const sent = stream.mock.calls.map(([message]) => Buffer.from(message).toString('utf8'))
    stream.mockRestore()
    // A normal switch reads and restores app.r14; a full reset would send the reset SQL.
    expect(sent.some(text => text.includes(instance.sessionResetSql))).toBe(false)
  })

  it('sends nothing extra on a handover while no owner changed settings, one combined query once one did', async () => {
    const instance = await createPGlite()
    const database = open(instance)
    const a = { id: 1, kind: 'connection' as const, lastSql: '' }
    const b = { id: 2, kind: 'connection' as const, lastSql: '' }
    async function turn(owner: typeof a, sql: string) {
      await database.lock.acquire(owner)
      try {
        return dataRowText(await database.query(sql))
      }
      finally {
        database.lock.release(owner)
      }
    }
    // The first exec reads the settings of a fresh session once.
    await turn(a, 'SELECT 1')
    const stream = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    for (let round = 0; round < 3; round++) {
      await turn(b, 'UPDATE pg_class SET relname = relname WHERE false')
      await turn(a, 'SELECT count(*) FROM pg_class')
    }
    expect(stream).toHaveBeenCalledTimes(6)
    await turn(a, `SET TimeZone = 'Asia/Tokyo'`)
    stream.mockClear()
    expect(await turn(b, `SELECT current_setting('TimeZone')`)).toContain('UTC')
    expect(stream).toHaveBeenCalledTimes(2)
    expect(await turn(a, `SELECT current_setting('TimeZone')`)).toContain('Asia/Tokyo')
  })

  it('fails the message when a switch fails, rather than run it with the previous owner\'s settings; the next one starts from a fresh session', async () => {
    const instance = await createPGlite()
    const database = open(instance)
    const a = { id: 1, kind: 'connection' as const, lastSql: '' }
    const b = { id: 2, kind: 'connection' as const, lastSql: '' }
    async function turn(owner: typeof a, sql: string) {
      await database.lock.acquire(owner)
      try {
        return dataRowText(await database.query(sql))
      }
      finally {
        database.lock.release(owner)
      }
    }
    await turn(a, `SELECT 1`)
    await turn(a, `SET app.tenant = 'A'`)
    const stream = vi.spyOn(instance.pglite, 'execProtocolRawStream').mockImplementationOnce(async () => {
      throw new Error('engine gone')
    })
    await expect(turn(b, `SELECT current_setting('app.tenant', true)`)).rejects.toThrow('engine gone')
    stream.mockRestore()
    expect(await turn(b, `SELECT coalesce(current_setting('app.tenant', true), '') = ''`)).toContain('t')
  })
})
