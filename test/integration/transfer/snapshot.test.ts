import type { SidegresServer } from '../../../src/index.ts'
import { existsSync } from 'node:fs'
import { link, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createPGlite, Database, PG_MAJOR } from '../../../src/database/index.ts'
import { PRE_SEED_SNAPSHOT, SEED_SNAPSHOT, snapshotFiles, snapshotSchema } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { openOffline } from '../../../src/offline.ts'
import { saveSnapshot, schemaFingerprint, TransferService, withTempInstance } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

/** Several PGlite boots per test; slow when the whole suite runs in parallel. */
const TIMEOUT_MS = 90_000
const dirs = tempDirs('transfer-snapshot')
const opened: Database[] = []
const servers: SidegresServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.close()))
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

async function offline() {
  const root = await dirs.create('offline')
  const dataDir = join(root, 'data')
  const homeDir = join(root, 'home')
  const instance = await createPGlite({ dataDir })
  await instance.pglite.exec(`CREATE TABLE item (id int primary key, name text); INSERT INTO item VALUES (1, 'one'), (2, 'two')`)
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  opened.push(database)
  const transfer = new TransferService({
    database,
    home: { homeDir, dataDir },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  function sql(text: string) {
    return transfer.run('test', {}, () => database.withInstance(pglite => pglite.exec(text)))
  }
  async function names() {
    return transfer.run('test', {}, () => database.withInstance(async (pglite) => {
      const { rows } = await pglite.query<{ name: string }>('SELECT name FROM item ORDER BY id')
      return rows.map(row => row.name)
    }))
  }
  return {
    root,
    dataDir,
    homeDir,
    database,
    transfer,
    sql,
    names,
  }
}

describe('snapshot', { timeout: TIMEOUT_MS }, () => {
  it('saves, lists, restores after changes and deletes', async () => {
    const { homeDir, transfer, sql, names } = await offline()
    const saved = await transfer.snapshotSave('before')
    expect(saved).toMatchObject({
      operation: 'snapshot.save',
      format: 'tgz',
      tableCount: 1,
      rowCount: 2,
    })
    const files = snapshotFiles(homeDir, 'before')
    expect(saved.file).toBe(files.archive)
    const meta = snapshotSchema.parse(JSON.parse(await readFile(files.meta, 'utf8')))
    expect(meta).toMatchObject({
      name: 'before',
      pgMajor: PG_MAJOR,
      origin: 'manual',
      tableCount: 1,
      rowCount: 2,
      sizeBytes: saved.sizeBytes,
    })
    expect(await transfer.snapshotList()).toEqual([meta])
    if (process.platform !== 'win32') {
      expect((await stat(files.dir)).mode & 0o777).toBe(0o700)
      expect((await stat(files.meta)).mode & 0o777).toBe(0o600)
    }

    await sql(`INSERT INTO item VALUES (3, 'three'); UPDATE item SET name = 'uno' WHERE id = 1`)
    await expect(transfer.snapshotRestore('before')).resolves.toMatchObject({
      operation: 'snapshot.restore',
      file: files.archive,
      tableCount: 1,
      rowCount: 2,
    })
    expect(await names()).toEqual(['one', 'two'])

    await transfer.snapshotDelete('before')
    expect(await transfer.snapshotList()).toEqual([])
    expect(existsSync(files.archive)).toBe(false)
    await expect(transfer.snapshotDelete('before')).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
    await expect(transfer.snapshotRestore('before')).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
  })

  it('publishes a replacement archive on force and deletes the superseded one', async () => {
    const { homeDir, transfer, sql, names } = await offline()
    const original = await transfer.snapshotSave('s1')
    await sql(`INSERT INTO item VALUES (3, 'three')`)
    await expect(transfer.snapshotSave('s1')).rejects.toMatchObject({ code: 'SNAPSHOT_EXISTS' })
    const replacement = await transfer.snapshotSave('s1', { force: true })
    expect(replacement.rowCount).toBe(3)
    expect(replacement.file).not.toBe(original.file)
    expect((await transfer.snapshotList()).map(snapshot => snapshot.rowCount)).toEqual([3])
    expect(existsSync(snapshotFiles(homeDir, 's1').archive)).toBe(false)

    await sql('DELETE FROM item')
    await expect(transfer.snapshotRestore('s1')).resolves.toMatchObject({ file: replacement.file, rowCount: 3 })
    expect(await names()).toEqual(['one', 'two', 'three'])
    await transfer.snapshotDelete('s1')
    expect(await readdir(snapshotFiles(homeDir, 's1').dir)).toEqual([])
  })

  it('rejects restore of a selected name after overwrite, deletion, and recreation', async () => {
    const { transfer, sql, names } = await offline()
    await transfer.snapshotSave('saved')
    const before = await transfer.snapshotInspect('saved')
    await sql(`UPDATE item SET name = 'new snapshot' WHERE id = 1`)
    await transfer.snapshotSave('saved', { force: true })
    const replacement = await transfer.snapshotInspect('saved')
    expect(replacement.generation).not.toBe(before.generation)
    await sql(`UPDATE item SET name = 'live data' WHERE id = 1`)
    await expect(transfer.snapshotRestore('saved', {
      expectedGeneration: before.generation,
    })).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })

    await transfer.snapshotDelete('saved')
    await expect(transfer.reset({ to: 'saved', expectedGeneration: replacement.generation })).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
    await transfer.snapshotSave('saved')
    const recreated = await transfer.snapshotInspect('saved')
    expect(recreated.generation).not.toBe(replacement.generation)
    await sql(`UPDATE item SET name = 'latest live data' WHERE id = 1`)
    await expect(transfer.reset({ to: 'saved', expectedGeneration: replacement.generation })).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
    expect(await names()).toEqual(['latest live data', 'two'])
    await transfer.snapshotRestore('saved')
    expect(await names()).toEqual(['live data', 'two'])
  })

  it('generates a stable selection for legacy snapshots and rejects replaced metadata with the same contents', async () => {
    const { homeDir, transfer, sql, names } = await offline()
    await transfer.snapshotSave('legacy')
    const { meta } = snapshotFiles(homeDir, 'legacy')
    const metadata = JSON.stringify(snapshotSchema.parse(JSON.parse(await readFile(meta, 'utf8'))))
    await writeFile(meta, metadata)
    const legacy = await transfer.snapshotInspect('legacy')
    expect(legacy.generation).toMatch(/^legacy:[0-9a-f]{64}$/)
    expect(await transfer.latestSnapshotForRestore()).toEqual(legacy)
    expect(await transfer.snapshotSelections()).toEqual([legacy])

    await writeFile(`${meta}.replacement`, metadata)
    await rename(`${meta}.replacement`, meta)
    await sql(`UPDATE item SET name = 'live data' WHERE id = 1`)
    await expect(transfer.snapshotRestore('legacy', { expectedGeneration: legacy.generation })).rejects.toMatchObject({ code: 'SNAPSHOT_CHANGED' })
    expect(await names()).toEqual(['live data', 'two'])

    const replacement = await transfer.snapshotInspect('legacy')
    expect(replacement.snapshot).toEqual(legacy.snapshot)
    await expect(transfer.reset({ to: 'legacy', expectedGeneration: replacement.generation })).resolves.toMatchObject({ operation: 'reset' })
    expect(await names()).toEqual(['one', 'two'])
  })

  it('preserves a snapshot when a differently spelled name resolves to its metadata', async () => {
    const { homeDir, transfer } = await offline()
    await transfer.snapshotSave('Saved')
    const original = snapshotFiles(homeDir, 'Saved')
    const alias = snapshotFiles(homeDir, 'saved')
    const metadata = await readFile(original.meta)
    if (!existsSync(alias.meta)) {
      await transfer.snapshotSave('saved')
      expect((await transfer.snapshotList()).map(snapshot => snapshot.name).sort()).toEqual(['Saved', 'saved'])
      await transfer.snapshotDelete('saved')
      await link(original.meta, alias.meta)
      await link(original.archive, alias.archive)
    }

    for (const force of [false, true]) {
      await expect(transfer.snapshotSave('saved', { force })).rejects.toMatchObject({ code: 'NAME_INVALID' })
    }
    await expect(transfer.snapshotDelete('saved')).rejects.toMatchObject({ code: 'NAME_INVALID' })
    expect(await readFile(alias.meta)).toEqual(metadata)
    expect(existsSync(alias.archive)).toBe(true)
    expect(await transfer.snapshotList()).toMatchObject([
      { name: 'Saved' },
    ])
  })

  it('keeps the previous snapshot restorable when an overwrite is aborted', async () => {
    const { homeDir, transfer, sql, names } = await offline()
    const original = await transfer.snapshotSave('saved')
    const before = await transfer.snapshotList()
    await sql(`INSERT INTO item VALUES (3, 'three')`)
    const controller = new AbortController()

    await expect(transfer.snapshotSave('saved', {
      force: true,
      signal: controller.signal,
      onProgress(event) {
        if (event.phase === 'write') {
          controller.abort()
        }
      },
    })).rejects.toMatchObject({ code: 'ABORTED' })

    expect(await transfer.snapshotList()).toEqual(before)
    expect((await readdir(snapshotFiles(homeDir, 'saved').dir)).sort()).toEqual(['saved.json', 'saved.tgz'])
    await expect(transfer.snapshotRestore('saved')).resolves.toMatchObject({ file: original.file, rowCount: 2 })
    expect(await names()).toEqual(['one', 'two'])
  })

  it('rejects invalid and reserved names for user calls', async () => {
    const { transfer } = await offline()
    for (const name of [
      '@import',
      '@capture',
      '@seed',
      '@pre-seed',
      'with space',
      'a/b',
      '',
      '..',
      'x'.repeat(65),
    ]) {
      await expect(transfer.snapshotSave(name)).rejects.toMatchObject({ code: 'NAME_INVALID' })
    }
    for (const name of ['@import', '@seed', '@pre-seed']) {
      await expect(transfer.snapshotDelete(name)).rejects.toMatchObject({ code: 'NAME_INVALID' })
    }
    await expect(transfer.snapshotSave('ok.name_1-2')).resolves.toMatchObject({ operation: 'snapshot.save' })
  })

  it('lets internal callers write @seed and @pre-seed and users restore them', async () => {
    const { transfer, sql, names } = await offline()
    await transfer.run('snapshot.save', {}, context => saveSnapshot(transfer, context, PRE_SEED_SNAPSHOT, { origin: 'seed', force: true }))
    await sql(`INSERT INTO item VALUES (3, 'three')`)
    await transfer.run('snapshot.save', {}, context => saveSnapshot(transfer, context, SEED_SNAPSHOT, { origin: 'seed', force: true }))
    await transfer.run('snapshot.save', {}, context => saveSnapshot(transfer, context, SEED_SNAPSHOT, { origin: 'seed', force: true }))
    expect(await transfer.snapshotList()).toMatchObject([
      { name: '@pre-seed', origin: 'seed', rowCount: 2 },
      { name: '@seed', origin: 'seed', rowCount: 3 },
    ])
    await expect(transfer.reset({ to: PRE_SEED_SNAPSHOT })).resolves.toMatchObject({ operation: 'reset', rowCount: 2 })
    expect(await names()).toEqual(['one', 'two'])
    await expect(transfer.snapshotRestore(SEED_SNAPSHOT)).resolves.toMatchObject({ operation: 'snapshot.restore', rowCount: 3 })
    expect(await names()).toEqual(['one', 'two', 'three'])
    await expect(transfer.snapshotSave(SEED_SNAPSHOT, { force: true })).rejects.toMatchObject({ code: 'NAME_INVALID' })
  })

  it('reserves every staged @pre-seed.next-<id> name and lets users restore and delete it', async () => {
    const { transfer, sql, names } = await offline()
    const staged = '@pre-seed.next-0a1b2c3d'
    await transfer.run('snapshot.save', {}, context => saveSnapshot(transfer, context, staged, { origin: 'seed', force: true }))
    await sql(`INSERT INTO item VALUES (3, 'three')`)
    await expect(transfer.snapshotSave(staged, { force: true })).rejects.toThrow(/reserved/)
    await expect(transfer.snapshotRestore(staged)).resolves.toMatchObject({ operation: 'snapshot.restore', rowCount: 2 })
    expect(await names()).toEqual(['one', 'two'])
    await transfer.snapshotDelete(staged)
    await expect(transfer.snapshotInspect(staged)).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
    await expect(transfer.snapshotDelete('@seed')).rejects.toThrow(/reserved/)
  })

  it('saves the @import baseline after a replace-import, unless noBaseline', async () => {
    const source = await offline()
    await source.sql(`INSERT INTO item VALUES (3, 'three')`)
    const file = join(source.root, 'source.tgz')
    await source.transfer.export({ file })

    const target = await offline()
    await expect(target.transfer.import({ file, mode: 'replace', noBaseline: true })).resolves.toMatchObject({ operation: 'import', rowCount: 3 })
    expect(await target.transfer.snapshotList()).toEqual([])
    await target.sql(`DELETE FROM item`)
    await target.transfer.import({ file, mode: 'replace' })
    expect(await target.transfer.snapshotList()).toMatchObject([
      { name: '@import', origin: 'import', rowCount: 3 },
    ])
    await target.sql(`DELETE FROM item`)
    await target.transfer.snapshotRestore('@import')
    expect(await target.names()).toEqual(['one', 'two', 'three'])
    await expect(target.transfer.import({ file, mode: 'merge' })).rejects.toMatchObject({ code: 'USAGE' })
  })

  it('refuses to restore a snapshot of another major', async () => {
    const { homeDir, transfer } = await offline()
    await transfer.snapshotSave('old')
    const { meta } = snapshotFiles(homeDir, 'old')
    const parsed = snapshotSchema.parse(JSON.parse(await readFile(meta, 'utf8')))
    await writeFile(meta, JSON.stringify({ ...parsed, pgMajor: '17' }))
    await expect(transfer.snapshotRestore('old')).rejects.toMatchObject({ code: 'PG_MAJOR_MISMATCH' })
  })

  it('reset() leaves an empty database and reset({ to }) restores a snapshot', async () => {
    const { transfer, names, sql } = await offline()
    await transfer.snapshotSave('base')
    await expect(transfer.reset()).resolves.toMatchObject({ operation: 'reset', tableCount: 0, rowCount: 0 })
    await expect(names()).rejects.toThrow('item')
    await sql('CREATE TABLE other (id int)')
    await expect(transfer.reset({ to: 'base' })).resolves.toMatchObject({ operation: 'reset', rowCount: 2 })
    expect(await names()).toEqual(['one', 'two'])
    await expect(transfer.reset({ to: 'missing' })).rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND' })
  })

  it('keeps snapshots in the temp home of an in-memory server and lists them in status', async () => {
    const server = await startTestServer()
    servers.push(server)
    const transfer = server.transfer
    await transfer.run('seed', {}, () => transfer.database.withInstance(pglite => pglite.exec('CREATE TABLE t (id int); INSERT INTO t VALUES (1)')))
    await transfer.snapshotSave('mem')
    expect(existsSync(snapshotFiles(server.homeDir, 'mem').archive)).toBe(true)
    expect((await server.status()).snapshots).toMatchObject([
      { name: 'mem' },
    ])
    await transfer.reset()
    await expect(transfer.snapshotRestore('mem')).resolves.toMatchObject({ rowCount: 1 })
  })
})

describe('snapshot fingerprint', { timeout: TIMEOUT_MS }, () => {
  const ITEM = 'CREATE TABLE item (id int primary key)'
  const AUDIT = 'CREATE TABLE audit_log (id int, note text)'

  async function storedFingerprint(homeDir: string, name: string) {
    return snapshotSchema.parse(JSON.parse(await readFile(snapshotFiles(homeDir, name).meta, 'utf8'))).schemaFingerprint
  }

  it('leaves out tables of the delta.excludeTables setting, online and offline', async () => {
    const withoutAudit = await withTempInstance({}, async ({ pglite }) => {
      await pglite.exec(ITEM)
      return schemaFingerprint(pglite)
    })

    const server = await startTestServer({
      delta: {
        excludeTables: ['audit_log'],
      },
    })
    servers.push(server)
    await server.transfer.run('seed', {}, () => server.transfer.database.withInstance(pglite => pglite.exec(`${ITEM}; ${AUDIT}`)))
    await server.transfer.snapshotSave('online')
    expect(await storedFingerprint(server.homeDir, 'online')).toBe(withoutAudit)

    const root = await dirs.create('exclude')
    const dataDir = join(root, 'data')
    await withTempInstance({ dataDir }, ({ pglite }) => pglite.exec(`${ITEM}; ${AUDIT}`))
    const session = await openOffline({
      dir: join(root, 'home'),
      dataDir,
      excludeTables: ['public.audit_log'],
    })
    try {
      await session.transfer.snapshotSave('offline')
    }
    finally {
      await session.close()
    }
    expect(await storedFingerprint(join(root, 'home'), 'offline')).toBe(withoutAudit)
  })

  const MIGRATION = `
    CREATE TABLE account (id serial primary key, email text NOT NULL, created timestamptz DEFAULT now());
    CREATE TABLE post (id int, account_id int REFERENCES account(id), body text, PRIMARY KEY (account_id, id));
    CREATE TABLE _prisma_migrations (id text primary key);
    CREATE SCHEMA prisma_contract;
    CREATE TABLE prisma_contract.marker (id int);
  `

  function fingerprintAfter(...statements: string[]) {
    return withTempInstance({}, async ({ pglite }) => {
      for (const statement of statements) {
        await pglite.exec(statement)
      }
      return schemaFingerprint(pglite)
    })
  }

  it('is stable for the same migrations and changes with a column or primary key', async () => {
    const first = await fingerprintAfter(MIGRATION)
    expect(first).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(await fingerprintAfter(MIGRATION, `INSERT INTO account (email) VALUES ('a@b')`)).toBe(first)
    expect(await fingerprintAfter(MIGRATION, 'ALTER TABLE _prisma_migrations ADD COLUMN x int; ALTER TABLE prisma_contract.marker ADD COLUMN y int')).toBe(first)
    expect(await fingerprintAfter(MIGRATION, 'ALTER TABLE post ADD COLUMN title text')).not.toBe(first)
    expect(await fingerprintAfter(MIGRATION, 'ALTER TABLE post ALTER COLUMN body SET NOT NULL')).not.toBe(first)
    expect(await fingerprintAfter(MIGRATION, 'ALTER TABLE post DROP CONSTRAINT post_pkey; ALTER TABLE post ADD PRIMARY KEY (id, account_id)')).not.toBe(first)
  })
})
