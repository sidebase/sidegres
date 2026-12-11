import type { SidegresServer } from '../../../src/index.ts'
import type { TransferProgress } from '../../../src/transfer/index.ts'
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { silentLogger } from '../../../src/logger.ts'
import { withTempInstance } from '../../../src/transfer/index.ts'
import { dumpInWorker } from '../../../src/transfer/sql/dumpWorkerClient.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const execFileAsync = promisify(execFile)
const dirs = tempDirs('transfer-sql-dump-worker')
const servers: SidegresServer[] = []
const clients: pg.Client[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.end().catch(() => {})))
  await Promise.all(servers.splice(0).map(server => server.close()))
})

afterAll(() => dirs.cleanup())

const TABLES = 350
const ROWS = 30

/** About 20 columns per table, two foreign keys, two indexes, a sequence and an enum, like a real app with ~350 tables. */
function schema(tables: number) {
  return `
  CREATE TYPE status AS ENUM ('active', 'inactive');
  DO $$ BEGIN FOR i IN 1..${tables} LOOP
    EXECUTE format('CREATE TABLE t%s (
      id serial PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz, state status NOT NULL DEFAULT %L,
      name text NOT NULL, description text, amount numeric(12,2), quantity int, flag boolean, meta jsonb, code varchar(64) UNIQUE,
      external_id uuid, score float8, notes text, tags text[], starts_on date, ends_on date, counter bigint,
      parent_id int %s, other_id int %s)', i, 'active',
      CASE WHEN i > 1 THEN format('REFERENCES t%s(id)', i - 1) ELSE '' END,
      CASE WHEN i > 2 THEN format('REFERENCES t%s(id)', i / 2) ELSE '' END);
    EXECUTE format('CREATE INDEX ON t%s (parent_id)', i);
    EXECUTE format('CREATE INDEX ON t%s (state, created_at)', i);
    EXECUTE format('CREATE SEQUENCE t%s_extra_seq', i);
    EXECUTE format('INSERT INTO t%s (name, code) SELECT %L || g, %L || g FROM generate_series(1, ${ROWS}) g', i, 'n', 'c');
  END LOOP; END $$;
`
}

async function seededServer(tables: number) {
  const server = await startTestServer()
  servers.push(server)
  const client = new pg.Client({ connectionString: server.url })
  client.on('error', () => {})
  clients.push(client)
  await client.connect()
  await client.query(schema(tables))
  return { server, client, root: await dirs.create('out') }
}

function exportUntil(server: SidegresServer, file: string, phase: string, signal?: AbortSignal) {
  const { promise: reached, resolve } = Promise.withResolvers<void>()
  const running = server.transfer.export({
    file,
    signal,
    onProgress: (event: TransferProgress) => {
      if (event.phase === phase) {
        resolve()
      }
    },
  })
  running.catch(() => {})
  return { reached, running }
}

describe('sql dump in a worker', () => {
  it('exports a large schema in time while the server keeps answering', { timeout: 120_000 }, async () => {
    const { server, client, root } = await seededServer(TABLES)
    const file = join(root, 'big.sql')
    const started = performance.now()
    let finished = false
    const { reached, running } = exportUntil(server, file, 'dump')
    void running.then(() => {
      finished = true
    }, () => {})
    await reached
    const answered = await client.query<{ one: number }>('SELECT 1 AS one')
    expect(answered.rows).toEqual([
      { one: 1 },
    ])
    expect(finished).toBe(false)

    await expect(running).resolves.toMatchObject({ format: 'sql', tableCount: TABLES, rowCount: TABLES * ROWS })
    expect(performance.now() - started).toBeLessThan(30_000)
    const sql = await readFile(file, 'utf8')
    expect(sql).toContain(`CREATE TABLE public.t${TABLES}`)
    expect(sql).toContain(`INSERT INTO public.t${TABLES} VALUES`)
  })

  it('stops the worker when the caller aborts during the dump', async () => {
    const { server, client, root } = await seededServer(20)
    const controller = new AbortController()
    const { reached, running } = exportUntil(server, join(root, 'big.sql'), 'dump', controller.signal)
    await reached
    const aborted = performance.now()
    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
    expect(performance.now() - aborted).toBeLessThan(2_000)
    expect(await readdir(root)).toEqual([])
    expect(server.transfer.busy).toBe(false)
    expect((await client.query('SELECT 1')).rowCount).toBe(1)
  })

  it('closes the server during the dump', async () => {
    const { server, root } = await seededServer(20)
    const { reached, running } = exportUntil(server, join(root, 'big.sql'), 'dump')
    await reached
    const closing = performance.now()
    servers.splice(0)
    await server.close()
    expect(performance.now() - closing).toBeLessThan(5_000)
    await expect(running).rejects.toMatchObject({ code: 'ABORTED' })
  })

  it('reports a failing pg_dump with its code and logs the worker stack', async () => {
    const archive = await withTempInstance({}, async ({ pglite }) => (await pglite.dumpDataDir('gzip')).arrayBuffer())
    const debug = vi.fn()
    const context = {
      signal: new AbortController().signal,
      progress: () => {},
      checkAborted: () => {},
      elapsedMs: () => 0,
    }
    await expect(dumpInWorker({
      archive,
      extensions: [],
      args: ['--no-such-option'],
      stripPolicy: false,
    }, context, { ...silentLogger, debug }))
      .rejects
      .toMatchObject({
        code: 'INTERNAL_ERROR',
        message: expect.stringContaining('pg_dump failed'),
      })
    expect(archive.byteLength).toBe(0)
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('pg_dump worker failed: Error: pg_dump failed'))
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('\n    at '))
  })

  // Worker threads kept freed memory in their glibc malloc arenas: +60 MB RSS per export, even of a tiny database.
  it.runIf(process.platform === 'linux')('keeps RSS flat over repeated dumps', { timeout: 120_000 }, async () => {
    const child = fileURLToPath(new URL('../../helpers/dumpRssChild.ts', import.meta.url))
    const { stdout } = await execFileAsync(process.execPath, [child, '6'])
    const [, warm, ...rest] = z.tuple([
      z.number(),
      z.number(),
    ], z.number()).parse(JSON.parse(stdout))
    expect(rest).toHaveLength(4)
    expect(Math.max(...rest) - warm).toBeLessThan(100 * 1024 * 1024)
  })
})
