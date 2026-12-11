import { Buffer } from 'node:buffer'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import { cstr, FrontendMessageType, int16, int32, message, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { bindAndExecute, parse, WireClient } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

// PGlite swallows the V8 stack overflow of these and answers nothing, with the statement half run (even with the
// larger stack of vitest.config.ts).
const DEEP = `select '${'['.repeat(100_000)}${']'.repeat(100_000)}'::jsonb`
const LOST = 'PGlite failed the statement without an error, most likely it ran out of stack'

describe('server: lost errors', () => {
  const { connect } = useTestServer()

  it('answers a statement PGlite fails silently with 54001 and keeps serving', { timeout: 30_000 }, async () => {
    const client = await connect()
    const result = await client.query(DEEP)
    expect(result.errors).toEqual([LOST])
    expect(client.errorCodes).toEqual(['54001'])
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect()).query('select 2')).rows).toEqual([
      ['2'],
    ])
  })

  it('rolls back the rest of the query, and fails an open transaction like Postgres', { timeout: 30_000 }, async () => {
    const client = await connect()
    await client.query('create table lost_rows (x int)')
    expect((await client.query(`insert into lost_rows values (1); ${DEEP}`)).errors).toEqual([LOST])
    expect((await client.query('begin; insert into lost_rows values (2)')).status).toBe(TransactionStatus.InTransaction)
    expect((await client.query(DEEP)).status).toBe(TransactionStatus.FailedTransaction)
    expect((await client.query('select 1')).errors[0]).toMatch(/current transaction is aborted/)
    await client.query('rollback')
    expect((await client.query('select count(*) from lost_rows')).rows).toEqual([
      ['0'],
    ])
  })

  it('answers a Parse PGlite fails silently, skips the batch to Sync and keeps serving', { timeout: 30_000 }, async () => {
    const client = await connect()
    const result = await client.send(Buffer.concat([
      parse('', DEEP),
      bindAndExecute(''),
      sync(),
    ]))
    expect(result.errors).toEqual([LOST])
    expect(client.errorCodes).toEqual(['54001'])
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await client.send(Buffer.concat([
      parse('', 'select 42'),
      bindAndExecute(''),
      sync(),
    ]))).rows).toEqual([
      ['42'],
    ])
  })

  it('keeps the engine running with pg_stat_statements, whose planner hook the overflow leaves mid-PG_TRY', { timeout: 60_000 }, async () => {
    const server = await startTestServer({
      extensions: ['pg_stat_statements'],
    })
    try {
      const client = await WireClient.connect(server.port)
      expect((await client.query(DEEP)).errors).toEqual([LOST])
      expect((await client.query(`select (repeat('[', 100000) || repeat(']', 100000))::jsonb`)).errors).toEqual([LOST])
      expect((await client.query('select 1')).rows).toEqual([
        ['1'],
      ])
      expect(client.errorCodes).toEqual(['54001', '54001'])

      client.close()
    }
    finally {
      await server.close()
    }
  })

  // Without pg_stat_statements the portal probe finds the active portal; with it, Postgres's error recovery fails itself.
  it.each([
    ['', []],
    [
      ' with pg_stat_statements',
      ['pg_stat_statements'],
    ],
  ])('reopens a disk database when an overflow at execution time leaves its portal active%s', { timeout: 60_000 }, async (_with, extensions) => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-lost-portal-'))
    const onFatal = vi.fn()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      extensions,
      onFatal,
    })
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(`create table lost_kept (x int); insert into lost_kept values (1); create function lost_nest(n int) returns int language plpgsql as $$ begin if n > 0 then return lost_nest(n - 1); end if; perform (repeat('[', 100000) || repeat(']', 100000))::jsonb; return 0; end $$`)
      setup.close()
      const client = await WireClient.connect(server.port)
      expect((await client.query('begin; insert into lost_kept values (2)')).status).toBe(TransactionStatus.InTransaction)
      expect((await client.query('select lost_nest(20)')).errors).toHaveLength(1)
      await vi.waitFor(() => expect(client.errorCodes).toContain('57P01'), { timeout: 10_000 })
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const result = await next.query('select count(*) from lost_kept')
        next.close()
        expect(result.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
      expect(onFatal).not.toHaveBeenCalled()
      client.close()
    }
    finally {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reopens a disk database after 10 stack overflows once the lock is free, outside the recovery budget', { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-lost-limit-'))
    const onFatal = vi.fn()
    const errors: string[] = []
    const warnings: string[] = []
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      onFatal,
      logger: {
        debug: () => {},
        info: () => {},
        warn: (...parts: unknown[]) => {
          warnings.push(parts.map(String).join(' '))
        },
        error: (...parts: unknown[]) => {
          errors.push(parts.map(String).join(' '))
        },
      },
    })
    try {
      const client = await WireClient.connect(server.port)
      await client.query('create table lost_limit (x int); insert into lost_limit values (1)')
      for (const _ of Array.from({ length: 10 }))
        await client.query(DEEP)
      await vi.waitFor(() => expect(client.errorCodes).toContain('57P01'), { timeout: 10_000 })
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const result = await next.query('select count(*) from lost_limit')
        next.close()
        expect(result.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
      expect(warnings).toContainEqual(expect.stringContaining('(10 since the engine was opened)'))
      expect(warnings).toContainEqual(expect.stringMatching(/^Reopening the database after 10 stack overflows/))
      expect(errors).toEqual([])
      expect(onFatal).not.toHaveBeenCalled()
      client.close()
    }
    finally {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The portal that ran stays active: the unnamed one is renamed while borrowing is on, a named one is prefixed.
  it.each([
    ['the unnamed portal, renamed while borrowing is on', ''],
    ['a named portal', 'lost_portal'],
  ])('reopens a disk database when an overflow at execution time through the extended protocol leaves %s active', { timeout: 60_000 }, async (_portal, portal) => {
    const dir = await mkdtemp(join(tmpdir(), 'sidegres-lost-execute-'))
    const onFatal = vi.fn()
    const server = await startTestServer({
      dir,
      dataDir: join(dir, 'data'),
      onFatal,
    })
    try {
      const setup = await WireClient.connect(server.port)
      await setup.query(`create table lost_kept (x int); insert into lost_kept values (1); create function lost_nest(n int) returns int language plpgsql as $$ begin if n > 0 then return lost_nest(n - 1); end if; perform (repeat('[', 100000) || repeat(']', 100000))::jsonb; return 0; end $$`)
      setup.close()
      const client = await WireClient.connect(server.port)
      const result = await client.send(Buffer.concat([
        parse('lost_statement', 'select lost_nest(20)'),
        message(FrontendMessageType.Bind, cstr(portal), cstr('lost_statement'), int16(0), int16(0), int16(0)),
        message(FrontendMessageType.Execute, cstr(portal), int32(0)),
        sync(),
      ]))
      expect(result.errors[0]).toMatch(/^PGlite stopped/)
      await vi.waitFor(() => expect(client.errorCodes).toContain('57P01'), { timeout: 10_000 })
      await vi.waitFor(async () => {
        const next = await WireClient.connect(server.port)
        const kept = await next.query('select count(*) from lost_kept')
        next.close()
        expect(kept.rows).toEqual([
          ['1'],
        ])
      }, { timeout: 20_000, interval: 200 })
      expect(onFatal).not.toHaveBeenCalled()
      client.close()
    }
    finally {
      await server.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
