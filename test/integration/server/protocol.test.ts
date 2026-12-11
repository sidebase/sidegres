import { Buffer } from 'node:buffer'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'pathe'
import { describe, expect, it, vi } from 'vitest'
import { CANCEL_REQUEST_CODE, int32, simpleQuery, SSL_REQUEST_CODE, sync, TransactionStatus } from '../../../src/protocol/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { bindAndExecute, functionCall, parse, PROTOCOL_VERSION_3, WireClient } from '../../helpers/wire.ts'
import { useTestServer } from './context.ts'

const pgDump18 = Number(/(\d+)\./.exec(spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout ?? '')?.[1] ?? 0) >= 18

function execFileResult(file: string, args: string[]) {
  return new Promise<{ code: number | null, stderr: string }>((resolve) => {
    const child = execFile(file, args, { timeout: 20_000 }, (_error, _stdout, stderr) => resolve({ code: child.exitCode, stderr }))
  })
}

describe('server: protocol', () => {
  const { server, connect } = useTestServer()

  it('answers queries and reports the transaction status', async () => {
    const client = await connect()
    expect(await client.query('SELECT 1')).toEqual({
      rows: [
        ['1'],
      ],
      errors: [],
      status: TransactionStatus.Idle,
    })
    expect((await client.query('BEGIN')).status).toBe(TransactionStatus.InTransaction)
    expect((await client.query('SELECT broken')).status).toBe(TransactionStatus.FailedTransaction)
    expect((await client.query('ROLLBACK')).status).toBe(TransactionStatus.Idle)
  })

  it('sends the specified ParameterStatus list and BackendKeyData with a random key on startup', async () => {
    const client = await connect('postgres', 'startup-check')
    expect(Object.keys(client.parameters).sort()).toEqual([
      'DateStyle',
      'IntervalStyle',
      'TimeZone',
      'application_name',
      'client_encoding',
      'integer_datetimes',
      'server_encoding',
      'server_version',
      'standard_conforming_strings',
    ])
    expect(client.parameters.application_name).toBe('startup-check')
    expect(client.parameters.client_encoding).toBe('UTF8')
    expect(client.parameters.server_version).toMatch(/^18\./)
    expect(client.processId).toBeGreaterThan(0)
    const other = await connect()
    expect(client.secretKey).not.toBe(other.secretKey)
    expect(client.received.slice(0, 2)).toEqual(['R', 'S'])
    expect(client.received.slice(-2)).toEqual(['K', 'Z'])
  })

  it('routes an empty database name to the main database', async () => {
    const writer = await connect('postgres')
    await writer.query('CREATE TABLE routed (id int); INSERT INTO routed VALUES (7)')
    const reader = await connect('')
    expect((await reader.query('SELECT id FROM routed')).rows).toEqual([
      ['7'],
    ])
    await writer.query('DROP TABLE routed')
  })

  it('handles messages split across packets and large messages', async () => {
    const client = await connect()
    client.socket.setNoDelay(true)
    const query = simpleQuery('SELECT 42')
    await client.writeFlushed(query.subarray(0, 3))
    await client.writeFlushed(query.subarray(3, 9))
    await client.writeFlushed(query.subarray(9))
    expect((await client.nextResult()).rows).toEqual([
      ['42'],
    ])

    const size = 5 * 1024 * 1024
    expect((await client.query(`SELECT length('${'a'.repeat(size)}')`)).rows).toEqual([
      [
        String(size),
      ],
    ])
  })

  it('rejects COPY FROM STDIN without hanging', async () => {
    const client = await connect()
    const result = await client.query('COPY users (name) FROM stdin')
    expect(result.errors[0]).toContain('COPY FROM STDIN is not supported')
    expect(client.errorCodes).toEqual(['0A000'])
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })

  // Each of these ended the PGlite engine: every later connection failed.
  it.each([
    ['/* x */ copy pg_am from stdin', 'COPY FROM STDIN is not supported'],
    ['select 1; copy pg_am from stdin', 'COPY FROM STDIN is not supported'],
    [`copy (select 1) to program 'id'`, 'COPY FROM PROGRAM and COPY TO PROGRAM are not supported'],
    [`copy pg_am from program 'id'`, 'COPY FROM PROGRAM and COPY TO PROGRAM are not supported'],
    [`do $$ begin execute 'copy (select 1) to program ''id'''; end $$`, 'COPY FROM PROGRAM and COPY TO PROGRAM are not supported'],
  ])('rejects %s in a simple query and stays usable', async (sql, error) => {
    const client = await connect()
    const result = await client.query(sql)
    expect(result.errors).toEqual([
      expect.stringContaining(error),
    ])
    expect(result.rows).toEqual([])
    expect(client.errorCodes).toEqual(['0A000'])
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect()).query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })

  it('refuses synchronized snapshots of parallel pg_dump inside the transaction, then serves others', async () => {
    const leader = await connect()
    await leader.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    const exported = await leader.query('SELECT pg_catalog.pg_export_snapshot()')
    expect(exported.errors).toEqual([
      expect.stringContaining('parallel pg_dump (-j) is not supported'),
    ])
    expect(leader.errorCodes).toEqual(['0A000'])
    // Like any failed statement, the refusal fails the open transaction.
    expect(exported.status).toBe(TransactionStatus.FailedTransaction)
    await leader.query('ROLLBACK')
    const worker = await connect()
    await worker.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
    expect((await worker.query(`SET TRANSACTION SNAPSHOT '00000003-0000001B-1'`)).errors).toEqual([
      expect.stringContaining('parallel pg_dump (-j) is not supported'),
    ])
    await worker.query('ROLLBACK')
    expect((await (await connect()).query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })

  it.skipIf(!pgDump18)('lets a real pg_dump -j2 fail fast instead of hanging', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pgdump-j-'))
    try {
      const started = performance.now()
      const result = await execFileResult('pg_dump', [
        '-h',
        '127.0.0.1',
        '-p',
        String(server().port),
        '-U',
        'postgres',
        '-Fd',
        '-j2',
        '-f',
        join(dir, 'out'),
        'postgres',
      ])
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('parallel pg_dump (-j) is not supported')
      expect(performance.now() - started).toBeLessThan(15_000)
      expect((await (await connect()).query('SELECT 3')).rows).toEqual([
        ['3'],
      ])
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.each([
    'copy pg_am from stdin',
    `/* x */ copy (select 1) to program 'id'`,
  ])('rejects %s in Parse, skips the batch up to Sync and stays usable', async (sql) => {
    const client = await connect()
    const result = await client.send(Buffer.concat([
      parse('', sql),
      bindAndExecute(''),
      sync(),
    ]))
    expect(result.errors).toHaveLength(1)
    expect(client.errorCodes).toEqual(['0A000'])
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
    expect((await (await connect()).query('SELECT 2')).rows).toEqual([
      ['2'],
    ])
  })

  // Each of these ended the PGlite engine for every client: the session is shared.
  it.each([
    [`set client_encoding to 'LATIN1'; select 'ä' as x`, 'LATIN1'],
    [`SET NAMES 'SJIS'; select '€😀' as x`, 'SJIS'],
    [`select set_config('client_encoding', 'LATIN1', false); select 'ä' as x`, 'LATIN1'],
  ])('rejects %s and stays usable', async (sql, encoding) => {
    const client = await connect()
    const result = await client.query(sql)
    expect(result.errors).toEqual([`client_encoding "${encoding}" is not supported: the server only speaks UTF8 (and SQL_ASCII)`])
    expect(client.errorCodes).toEqual(['0A000'])
    expect((await client.query(`select 'ä€😀' as x`)).rows).toEqual([
      ['ä€😀'],
    ])
    expect((await (await connect()).query(`show client_encoding`)).rows).toEqual([
      ['UTF8'],
    ])
  })

  it('allows reading settings and naming them in ordinary SQL', async () => {
    const client = await connect()
    const result = await client.query(`SELECT name, setting FROM pg_settings WHERE name IN ('client_encoding', 'max_stack_depth', 'temp_file_limit') ORDER BY name`)
    expect(result.errors).toEqual([])
    expect(result.rows).toEqual([
      ['client_encoding', 'UTF8'],
      ['max_stack_depth', '200'],
      ['temp_file_limit', '1048576'],
    ])
  })

  it('refuses CREATE DATABASE: only the main and shadow databases exist', async () => {
    const client = await connect()
    const result = await client.query('create database app')
    expect(result.errors).toEqual(['CREATE DATABASE is not supported: the server serves only the main database and the Prisma shadow database'])
    expect(client.errorCodes).toEqual(['0A000'])
    expect((await client.query(`select count(*) from pg_database where datname = 'app'`)).rows).toEqual([
      ['0'],
    ])
  })

  it('fails an open transaction on a refused statement, like Postgres', async () => {
    const client = await connect()
    await client.query('create table refused_tx (x int)')
    expect((await client.query('begin; insert into refused_tx values (1)')).status).toBe(TransactionStatus.InTransaction)
    const refused = await client.query(`set client_encoding to 'LATIN1'`)
    expect(refused.errors[0]).toMatch(/^client_encoding "LATIN1" is not supported/)
    expect(refused.status).toBe(TransactionStatus.FailedTransaction)
    expect((await client.query('select 1')).errors[0]).toMatch(/current transaction is aborted/)
    expect(client.errorCodes).toEqual(['0A000', '25P02'])
    await client.query('rollback')
    expect((await client.query('select count(*) from refused_tx')).rows).toEqual([
      ['0'],
    ])
  })

  it('rolls back the batch before a refused Parse', async () => {
    const client = await connect()
    await client.query('create table refused_batch (x int)')
    const result = await client.send(Buffer.concat([
      parse('', 'insert into refused_batch values (1)'),
      bindAndExecute(''),
      parse('', 'copy refused_batch from stdin'),
      bindAndExecute(''),
      sync(),
    ]))
    expect(result.errors).toEqual(['COPY FROM STDIN is not supported over the wire. Use `pg_dump --inserts`, or `sidegres import`.'])
    expect(client.errorCodes).toEqual(['0A000'])
    expect(result.status).toBe(TransactionStatus.Idle)
    expect((await client.query('select count(*) from refused_batch')).rows).toEqual([
      ['0'],
    ])
  })

  it('rejects another client encoding in Parse and allows UTF8 and SQL_ASCII', async () => {
    const client = await connect()
    const result = await client.send(Buffer.concat([
      parse('', `select set_config('client_encoding', 'SJIS', false)`),
      bindAndExecute(''),
      sync(),
    ]))
    expect(result.errors).toHaveLength(1)
    expect(client.errorCodes).toEqual(['0A000'])
    // SQL_ASCII converts nothing: the UTF8 bytes pass through.
    expect((await client.query(`set client_encoding to 'SQL_ASCII'; select 'ä€😀' as x`)).rows).toEqual([
      ['ä€😀'],
    ])
    expect((await client.query(`reset client_encoding; set names 'utf-8'; select 'ä' as x`)).rows).toEqual([
      ['ä'],
    ])
  })

  it('ends the batch after a FunctionCall error, so later calls and queries are answered', async () => {
    const client = await connect()
    const [[int4pl] = []] = (await client.query(`select 'int4pl(int4,int4)'::regprocedure::oid`)).rows
    const missing = await client.send(functionCall(1, []))
    expect(missing.errors).toHaveLength(1)
    expect(missing.status).toBe(TransactionStatus.Idle)
    const sum = await client.send(functionCall(Number(int4pl), ['2', '3']))
    expect(sum.errors).toEqual([])
    expect(client.received).toContain('V')
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('answers ROLLBACK after a failed lo_unlink in a transaction, like psql \\lo_unlink', async () => {
    const client = await connect()
    const [[loUnlink] = []] = (await client.query(`select 'lo_unlink(oid)'::regprocedure::oid`)).rows
    await client.query('begin')
    const failed = await client.send(functionCall(Number(loUnlink), ['0']))
    expect(failed.errors[0]).toMatch(/large object 0 does not exist/)
    expect(failed.status).toBe(TransactionStatus.FailedTransaction)
    expect((await client.query('rollback')).status).toBe(TransactionStatus.Idle)
  })

  it('refuses encoding conversions PGlite cannot run and keeps serving', async () => {
    const client = await connect()
    for (const sql of [
      `select convert_to('é', 'LATIN1')`,
      `select convert('\\xc3a9'::bytea, 'UTF8', 'WIN1252')`,
      `select convert_from('\\x82a0'::bytea, 'SJIS')`,
      `select pg_catalog.convert_to('é', 'LATIN2')`,
      `select convert_to('é', current_setting('server_encoding') || '')`,
      `copy (select 'é') to stdout (encoding 'LATIN1')`,
      `select convert_to/**/('é', 'LATIN1')`,
      `select convert_to --x\n('é', 'LATIN1')`,
    ]) {
      expect((await client.query(sql)).errors).toHaveLength(1)
    }
    expect(client.errorCodes).toEqual(Array.from({ length: 8 }).fill('0A000'))
    expect((await client.query(`select convert_to('abc', 'UTF8')`)).rows).toEqual([
      ['\\x616263'],
    ])
    expect((await client.query(`select convert_from('\\xe9'::bytea, 'LATIN1'), convert('\\xe9'::bytea, 'LATIN1', 'UTF8')`)).rows).toEqual([
      ['é', '\\xc3a9'],
    ])
    expect((await client.query(`select 'convert_to' as convert_to`)).rows).toEqual([
      ['convert_to'],
    ])
  })

  it('lets other internal functions and C functions reach PGlite, which keeps serving', async () => {
    const client = await connect()
    expect((await client.query(`create function lowlevel_in(cstring) returns int4 language internal immutable strict as 'int4in'; select lowlevel_in('42')`)).rows).toEqual([
      ['42'],
    ])
    expect((await client.query(`create function lowlevel_c(int) returns int language c as '$libdir/nonexistent_lib', 'f'`)).errors[0]).toMatch(/could not access file/)
    expect(client.errorCodes).toEqual(['58P01'])
    expect((await client.query('select 1')).rows).toEqual([
      ['1'],
    ])
  })

  it('answers conversions built at run time with an engine error, refuses low-level functions and conversions, and keeps serving', async () => {
    const client = await connect()
    // Built at run time: past the static guards, stopped by the turned-off default conversion.
    expect((await client.query(`do $$ begin execute 'select conv' || 'ert_to(''é'', ''LATIN1'')'; end $$`)).errors[0]).toMatch(/default conversion function for encoding "UTF8" to "LATIN1" does not exist/)
    expect((await client.query(`do $$ begin execute 'copy (select ''é'') to ''/tmp/conversion.csv'' (encoding ''latin1'')'; end $$`)).errors[0]).toMatch(/^COPY with ENCODING "latin1" is not supported/)
    expect((await client.query(`create function myconv(text, name) returns bytea language internal strict as 'pg_convert_to'`)).errors[0]).toMatch(/^functions bound to pg_convert, pg_convert_to or pg_convert_from are not supported/)
    expect((await client.query(`create default conversion myconv for 'UTF8' to 'LATIN1' from utf8_to_iso8859_1`)).errors[0]).toMatch(/^CREATE CONVERSION, ALTER CONVERSION and statements over pg_conversion/)
    expect(client.errorCodes).toEqual(['42883', '0A000', '0A000', '0A000'])
    expect((await client.query(`select to_tsvector('german', 'Häuser')`)).rows).toEqual([
      [`'haus':1`],
    ])
  })

  it('refuses statements over pg_conversion that could turn the broken conversions on again, and COPY ENCODING in bodies', async () => {
    const client = await connect()
    const created = await client.query('create view conversions as select * from pg_catalog.pg_conversion')
    expect(created.errors[0]).toMatch(/^CREATE CONVERSION, ALTER CONVERSION and statements over pg_conversion/)
    expect((await client.query(`update conversions set condefault = true where conname = 'utf8_to_iso_8859_1'`)).errors[0]).toMatch(/does not exist/)
    expect((await client.query(`do $$ begin execute 'copy (select 1) to ''/tmp/x.csv'' (encoding ''latin1'')'; end $$`)).errors[0]).toMatch(/^COPY with ENCODING "latin1" is not supported/)
    expect((await client.query(`copy pg_conversion from '/tmp/conversions.csv'`)).errors).toHaveLength(1)
    expect((await client.query('alter conversion utf8_to_iso_8859_1 rename to other')).errors).toHaveLength(1)
    expect(client.errorCodes).toEqual([
      '0A000',
      '42P01',
      '0A000',
      '0A000',
      '0A000',
    ])
    expect((await client.query(`select count(*) from pg_conversion where condefault`)).rows).toEqual([
      ['1'],
    ])
  })

  it('answers a startup packet asking for another client encoding with a notice and UTF8', async () => {
    const socket = net.connect({ port: server().port, host: '127.0.0.1' })
    await new Promise(resolve => socket.once('connect', resolve))
    const body = Buffer.concat([
      int32(PROTOCOL_VERSION_3),
      ...[
        'user',
        'postgres',
        'database',
        'postgres',
        'client_encoding',
        'LATIN1',
      ].map(text => Buffer.from(`${text}\0`)),
      Buffer.from([0]),
    ])
    let received = Buffer.alloc(0)
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])
    })
    socket.write(Buffer.concat([
      int32(body.length + 4),
      body,
    ]))
    await vi.waitFor(() => expect(received.includes(Buffer.from('Z\0\0\0\x05I', 'latin1'))).toBe(true))
    const text = received.toString('utf8')
    expect(text).toContain('client_encoding "LATIN1" is not supported, using UTF8')
    expect(text).toContain('client_encoding\0UTF8\0')
    socket.destroy()
  })

  it('declines SSL and survives cancel requests and garbage', async () => {
    const port = server().port
    const ssl = net.connect({ port, host: '127.0.0.1' })
    const sslAnswer = new Promise<string>(resolve => ssl.once('data', chunk => resolve(chunk.toString())))
    ssl.write(Buffer.concat([
      int32(8),
      int32(SSL_REQUEST_CODE),
    ]))
    expect(await sslAnswer).toBe('N')
    ssl.destroy()

    for (const packet of [
      Buffer.concat([
        int32(16),
        int32(CANCEL_REQUEST_CODE),
        int32(1),
        int32(0),
      ]),
      Buffer.from('GET / HTTP/1.1\r\n\r\n'),
    ]) {
      const socket = net.connect({ port, host: '127.0.0.1' })
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
      socket.write(packet)
      await closed
    }

    const client = await connect()
    expect((await client.query('SELECT 1')).rows).toEqual([
      ['1'],
    ])
  })
})

describe('server: logical replication subscriptions', () => {
  it('refuses CREATE and ALTER SUBSCRIPTION without loading anything, so text search dictionaries still load', async () => {
    // A server of its own: before the guard, the failed library load broke every later load of this engine.
    const server = await startTestServer()
    try {
      const client = await WireClient.connect(server.port)
      for (const sql of [
        `create subscription sub connection 'host=127.0.0.1 dbname=postgres' publication pub`,
        `alter subscription sub disable`,
        `do $$ begin execute 'create subscription s connection ''host=127.0.0.1'' publication p with (connect=false)'; end $$`,
      ]) {
        expect((await client.query(sql)).errors).toEqual(['logical replication subscriptions are not supported: PGlite cannot load the replication library'])
      }
      expect(client.errorCodes).toEqual(['0A000', '0A000', '0A000'])
      expect((await client.query(`select to_tsvector('german', 'Häuser')`))).toEqual({
        rows: [
          [`'haus':1`],
        ],
        errors: [],
        status: TransactionStatus.Idle,
      })
      client.close()
    }
    finally {
      await server.close()
    }
  })

  it('runs a code body with an escaped quote in E\'…\' that names no subscription', async () => {
    const server = await startTestServer()
    try {
      const client = await WireClient.connect(server.port)
      expect((await client.query(String.raw`DO $$ BEGIN RAISE NOTICE '%', format('%I.%I = %L', 'Sch', 'tbl', E'it\'s'); END $$`)).errors).toEqual([])
      client.close()
    }
    finally {
      await server.close()
    }
  })
})
