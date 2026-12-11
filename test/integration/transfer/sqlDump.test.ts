import type { Logger } from '../../../src/logger.ts'
import type { TransferProgress } from '../../../src/transfer/index.ts'
import { readdir, readFile, stat } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { isPlainScript, pgDumpArgs, TransferService, withTempInstance } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('transfer-sql-dump')
const opened: Database[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

const SEED = `
  CREATE TABLE a (id int primary key, note text);
  INSERT INTO a SELECT i, 'row ' || i || E'\\\\;\\n' FROM generate_series(1, 25) i;
  CREATE SCHEMA other;
  CREATE TABLE other.b (id int);
  INSERT INTO other.b VALUES (1), (2);
  CREATE FUNCTION other.f() RETURNS int LANGUAGE sql AS $fn$ SELECT 1; $fn$;
`

async function seededService(logger: Logger = silentLogger) {
  const root = await dirs.create('dump')
  const dataDir = join(root, 'data')
  const instance = await createPGlite({ dataDir })
  await instance.pglite.exec(SEED)
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  opened.push(database)
  const transfer = new TransferService({
    database,
    home: { homeDir: `${dataDir}.sidegres`, dataDir },
    logger,
    options: { extensions: [], synchronousCommit: false },
  })
  return { root, database, transfer, instance }
}

async function searchPath(database: Database) {
  return database.withInstance(async (pglite) => {
    const result = await pglite.query<{ search_path: string }>('SHOW search_path')
    return result.rows[0]?.search_path
  })
}

describe('sql dump arguments', () => {
  it('maps the only flags and refuses both', () => {
    const base = [
      '--no-owner',
      '--no-privileges',
      '--inserts',
      '--rows-per-insert=500',
    ]
    expect(pgDumpArgs({})).toEqual(base)
    expect(pgDumpArgs({ onlyStructure: true })).toEqual([...base, '--schema-only'])
    expect(pgDumpArgs({ onlyData: true })).toEqual([...base, '--data-only'])
    expect(() => pgDumpArgs({ onlyStructure: true, onlyData: true })).toThrow(expect.objectContaining({ code: 'USAGE' }))
  })
})

describe('sql dump', () => {
  it('writes INSERT rows and leaves the session writable with its search_path', async () => {
    const { root, database, transfer } = await seededService()
    const before = await database.runInternal('transfer', () => searchPath(database))
    const events: TransferProgress[] = []
    const file = join(root, 'out.sql')
    const result = await transfer.export({
      file,
      onProgress: event => events.push(event),
    })
    expect(result).toMatchObject({
      operation: 'export',
      file,
      format: 'sql',
      tableCount: 2,
      rowCount: 27,
    })
    expect(result.sizeBytes).toBeGreaterThan(0)
    expect(events.map(event => event.phase)).toEqual(['count', 'dump', 'write'])
    expect(await readdir(root)).toEqual(['data', 'out.sql'])

    const sql = await readFile(file, 'utf8')
    expect(sql).not.toMatch(/FROM\s+stdin/i)
    expect(isPlainScript(sql)).toBe(true)
    expect(sql).toContain('INSERT INTO public.a VALUES')
    expect(sql).toContain('CREATE TABLE other.b')
    expect(sql).not.toMatch(/OWNER TO|GRANT /)

    expect(database.lock.owner).toBeNull()
    await database.runInternal('transfer', async () => {
      await database.withInstance(pglite => pglite.exec('INSERT INTO a VALUES (100, \'after\')'))
      expect(await searchPath(database)).toBe(before)
    })
  })

  it('round-trips into a fresh instance', async () => {
    const { root, transfer } = await seededService()
    const file = join(root, 'out.sql')
    await transfer.export({ file })
    const sql = await readFile(file, 'utf8')
    await withTempInstance({ extensions: [] }, async (instance) => {
      await instance.pglite.exec(sql)
      await instance.pglite.exec(instance.sessionResetSql)
      const rows = await instance.pglite.query<{ note: string }>('SELECT note FROM a WHERE id = 3')
      expect(rows.rows[0]?.note).toBe('row 3\\;\n')
      const fn = await instance.pglite.query<{ value: number }>('SELECT other.f() AS value')
      expect(fn.rows[0]?.value).toBe(1)
    })
  })

  it('dumps a schema whose catalog queries exceed 8 KiB', async () => {
    const { root, transfer, instance } = await seededService()
    await instance.pglite.exec(`DO $$ BEGIN FOR i IN 1..800 LOOP EXECUTE format('CREATE TABLE wide_%s (id int PRIMARY KEY)', i); END LOOP; END $$`)
    const file = join(root, 'out.sql')
    const started = performance.now()
    await expect(transfer.export({ file, onlyStructure: true })).resolves.toMatchObject({ tableCount: 802 })
    expect(performance.now() - started).toBeLessThan(15_000)
    expect(await readFile(file, 'utf8')).toContain('CREATE TABLE public.wide_800')
  })

  it('writes only structure or only data', async () => {
    const { root, transfer } = await seededService()
    const structure = join(root, 'structure.sql')
    await expect(transfer.export({ file: structure, onlyStructure: true })).resolves.toMatchObject({ rowCount: 0 })
    const structureSql = await readFile(structure, 'utf8')
    expect(structureSql).toContain('CREATE TABLE public.a')
    expect(structureSql).not.toContain('INSERT INTO')

    const data = join(root, 'data.sql')
    await transfer.export({ file: data, onlyData: true })
    const dataSql = await readFile(data, 'utf8')
    expect(dataSql).not.toContain('CREATE TABLE')
    expect(dataSql).toContain('INSERT INTO public.a VALUES')

    await expect(transfer.export({
      file: join(root, 'both.sql'),
      onlyData: true,
      onlyStructure: true,
    }))
      .rejects
      .toMatchObject({ code: 'USAGE' })
  })

  it('refuses an existing file without force and overwrites it with force', async () => {
    const { root, transfer } = await seededService()
    const file = join(root, 'out.sql')
    await transfer.export({ file })
    await expect(transfer.export({ file })).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(transfer.export({ file, force: true })).resolves.toMatchObject({ rowCount: 27 })
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
  })

  it('removes the partial file when the dump is aborted', async () => {
    const { root, database, transfer } = await seededService()
    const controller = new AbortController()
    const file = join(root, 'out.sql')
    await expect(transfer.export({
      file,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.phase === 'write') {
          controller.abort()
        }
      },
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await readdir(root)).toEqual(['data'])
    await database.runInternal('transfer', () => database.withInstance(pglite => pglite.exec('INSERT INTO a VALUES (101, \'x\')')))
  })

  it('runs pg_dump on a copy and leaves the live session alone', async () => {
    const { root, transfer, instance } = await seededService()
    const raw = vi.spyOn(instance.pglite, 'execProtocolRawStream')
    const exec = vi.spyOn(instance.pglite, 'exec')
    await expect(transfer.export({
      file: join(root, 'out.sql'),
    })).resolves.toMatchObject({ format: 'sql' })
    expect(raw).not.toHaveBeenCalled()
    expect(exec.mock.calls.map(([sql]) => sql)).toEqual(['CHECKPOINT'])
  })

  it('reports EXPORT_FAILED for an unwritable target and leaves no file', async () => {
    const { root, transfer } = await seededService()
    await expect(transfer.export({
      file: join(root, 'missing', 'out.sql'),
    })).rejects.toMatchObject({ code: 'EXPORT_FAILED' })
    expect(await readdir(root)).toEqual(['data'])
  })
})
