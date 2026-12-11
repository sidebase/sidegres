import type { TransferProgress } from '../../../src/transfer/index.ts'
import { Buffer } from 'node:buffer'
import { existsSync, unlinkSync } from 'node:fs'
import { readdir, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { gzipSync } from 'node:zlib'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { discardSwap, swapPaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { buildFromArchive, countRows, TransferService, withTempInstance } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('transfer-archive')
const opened: Database[] = []

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

/** A `.tgz` whose only entry is a root `PG_VERSION`: passes the major check, cannot start. */
function pgVersionOnlyArchive(major: string, padTo = 0) {
  const content = Buffer.from(`${major}\n`.padEnd(padTo, ' '))
  const header = Buffer.alloc(512)
  header.write('PG_VERSION', 0, 'utf8')
  header.write('0000644\0', 100, 'latin1')
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1')
  header.write('0', 156, 'latin1')
  const data = Buffer.alloc(Math.ceil(content.length / 512) * 512)
  content.copy(data)
  return gzipSync(Buffer.concat([
    header,
    data,
    Buffer.alloc(1024),
  ]))
}

const SEED = `
  CREATE TABLE a (id int primary key, note text);
  INSERT INTO a SELECT i, 'row ' || i FROM generate_series(1, 25) i;
  CREATE SCHEMA other;
  CREATE TABLE other.b (id int);
  INSERT INTO other.b VALUES (1), (2);
`

async function seededService(dataDir: string) {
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
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  return { database, transfer }
}

async function exported() {
  const root = await dirs.create('export')
  const { database, transfer } = await seededService(join(root, 'data'))
  const file = join(root, 'out.tgz')
  const result = await transfer.export({ file })
  return {
    root,
    database,
    transfer,
    file,
    result,
  }
}

describe('archive export', () => {
  it('writes the archive and reports counts; the session still accepts writes', async () => {
    const events: TransferProgress[] = []
    const root = await dirs.create('export')
    const { database, transfer } = await seededService(join(root, 'data'))
    const file = join(root, 'out.tgz')
    const result = await transfer.export({
      file,
      onProgress: event => events.push(event),
    })
    expect(result).toMatchObject({
      operation: 'export',
      file,
      format: 'tgz',
      tableCount: 2,
      rowCount: 27,
    })
    expect(result.sizeBytes).toBeGreaterThan(0)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(events.map(event => event.phase)).toEqual([
      'checkpoint',
      'count',
      'archive',
      'write',
    ])
    expect(await readdir(root)).toEqual(['data', 'out.tgz'])
    await database.query('INSERT INTO a VALUES (100, \'after\')')
    expect(database.lock.owner).toBeNull()
  })

  it('exports an in-memory server through server.transfer', async () => {
    const server = await startTestServer()
    try {
      const root = await dirs.create('export')
      const file = join(root, 'memory.tar.gz')
      await expect(server.transfer.export({ file })).resolves.toMatchObject({ format: 'tgz', tableCount: 0, rowCount: 0 })
      expect(existsSync(file)).toBe(true)
      await expect(server.transfer.import({ file, mode: 'replace', noBaseline: true }))
        .resolves
        .toMatchObject({ format: 'tgz', tableCount: 0, rowCount: 0 })
    }
    finally {
      await server.close()
    }
  })

  it('refuses an existing file without force and overwrites it with force', async () => {
    const { transfer, file } = await exported()
    await expect(transfer.export({ file })).rejects.toMatchObject({ code: 'FILE_EXISTS' })
    await expect(transfer.export({ file, force: true })).resolves.toMatchObject({ rowCount: 27 })
    if (process.platform !== 'win32') {
      expect((await stat(file)).mode & 0o777).toBe(0o600)
    }
  })

  it('reports EXPORT_FAILED and leaves no partial file', async () => {
    const root = await dirs.create('export')
    const { transfer } = await seededService(join(root, 'data'))
    const file = join(root, 'missing-dir', 'out.tgz')
    await expect(transfer.export({ file })).rejects.toMatchObject({ code: 'EXPORT_FAILED' })
    expect(await readdir(root)).toEqual(['data'])
  })

  it('maps file-system errors of the target path to EXPORT_FAILED', async () => {
    const root = await dirs.create('export')
    const { transfer } = await seededService(join(root, 'data'))
    await writeFile(join(root, 'plain'), '')
    await expect(transfer.export({
      file: join(root, 'plain', 'out.tgz'),
    })).rejects.toMatchObject({ code: 'EXPORT_FAILED' })
  })

  it('removes the temp file when aborted', async () => {
    const root = await dirs.create('export')
    const { transfer } = await seededService(join(root, 'data'))
    const controller = new AbortController()
    const file = join(root, 'out.tgz')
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
  })

  it('rejects flag combinations that do not apply to archives', async () => {
    const root = await dirs.create('export')
    const { transfer } = await seededService(join(root, 'data'))
    await expect(transfer.export({
      file: join(root, 'x.tgz'),
      onlyData: true,
    })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.export({
      file: join(root, 'x.bin'),
    })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.export({
      file: join(root, 'x.bin'),
      format: 'tgz',
    })).resolves.toMatchObject({ format: 'tgz' })
  })
})

describe('build from archive', () => {
  it('stages and verifies an archive without opening the live directory', async () => {
    const { transfer, file, result } = await exported()
    const target = join(await dirs.create('build'), 'data')
    const { next } = swapPaths(target)
    const built = await transfer.run('import', {}, context => buildFromArchive({
      file,
      dataDir: target,
      options: transfer.options,
      context,
    }))
    expect(built).toMatchObject({
      kind: 'directory',
      path: next,
      tableCount: result.tableCount,
      rowCount: result.rowCount,
    })
    expect(existsSync(target)).toBe(false)
    await withTempInstance({ dataDir: next }, async ({ pglite }) => {
      expect(await countRows(pglite)).toBe(27)
    })
    await discardSwap(target)
  })

  it('returns an open in-memory instance in memory mode', async () => {
    const { transfer, file } = await exported()
    const built = await transfer.run('import', {}, context => buildFromArchive({
      file,
      dataDir: 'memory://',
      options: transfer.options,
      context,
    }))
    if (built.kind !== 'memory') {
      throw new Error('expected a memory build')
    }
    try {
      expect(built.rowCount).toBe(27)
      expect(await countRows(built.instance.pglite)).toBe(27)
    }
    finally {
      await built.instance.pglite.close()
    }
  })

  it('refuses another Postgres major before loading anything', async () => {
    const { transfer, file } = await exported()
    const root = await dirs.create('build')
    const target = join(root, 'data')
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file,
      dataDir: target,
      options: transfer.options,
      context,
      pgMajor: '17',
    })))
      .rejects
      .toMatchObject({
        code: 'PG_MAJOR_MISMATCH',
        details: { found: '18', expected: '17' },
      })
    expect(await readdir(root)).toEqual([])
  })

  it('fails with IMPORT_FAILED for a file that is no archive, and FILE_NOT_FOUND for a missing one', async () => {
    const { transfer } = await exported()
    const root = await dirs.create('build')
    const bogus = join(root, 'bogus.tgz')
    await writeFile(bogus, 'not gzip')
    const target = join(root, 'data')
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file: bogus,
      dataDir: target,
      options: transfer.options,
      context,
    })))
      .rejects
      .toMatchObject({ code: 'IMPORT_FAILED' })
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file: join(root, 'none.tgz'),
      dataDir: target,
      options: transfer.options,
      context,
    })))
      .rejects
      .toMatchObject({ code: 'FILE_NOT_FOUND' })
    expect(await readdir(root)).toEqual(['bogus.tgz'])
  })

  it('keeps the existing connection usable when the archive disappears before opening', async () => {
    const root = await dirs.create('build')
    const file = join(root, 'removed.tgz')
    await writeFile(file, pgVersionOnlyArchive('18'))
    const server = await startTestServer()
    const client = new pg.Client({ connectionString: server.url })
    try {
      await client.connect()
      await client.query(SEED)
      await expect(server.transfer.import({
        file,
        mode: 'replace',
        onProgress: ({ phase }) => {
          if (phase === 'check') {
            unlinkSync(file)
          }
        },
      })).rejects.toMatchObject({
        code: 'IMPORT_FAILED',
        cause: { code: 'ENOENT' },
      })
      expect((await client.query('SELECT count(*)::int AS count FROM a')).rows).toEqual([
        { count: 25 },
      ])
    }
    finally {
      await client.end().finally(() => server.close())
    }
  })

  it('rejects an incomplete archive before creating a workspace', async () => {
    const { transfer } = await exported()
    const root = await dirs.create('build')
    const file = join(root, 'broken.tgz')
    await writeFile(file, pgVersionOnlyArchive('18'))
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file,
      dataDir: join(root, 'data'),
      options: transfer.options,
      context,
    })))
      .rejects
      .toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await readdir(root)).toEqual(['broken.tgz'])
  })
  it('treats an oversized root PG_VERSION as no archive and a path below a file as missing', async () => {
    const { transfer } = await exported()
    const root = await dirs.create('build')
    const file = join(root, 'big.tgz')
    await writeFile(file, pgVersionOnlyArchive('18', 100))
    const target = join(root, 'data')
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file,
      dataDir: target,
      options: transfer.options,
      context,
    })))
      .rejects
      .toMatchObject({
        code: 'IMPORT_FAILED',
        message: expect.stringContaining('no PG_VERSION'),
      })
    await expect(transfer.run('import', {}, context => buildFromArchive({
      file: join(file, 'x.tgz'),
      dataDir: target,
      options: transfer.options,
      context,
    })))
      .rejects
      .toMatchObject({ code: 'FILE_NOT_FOUND' })
  })
})
