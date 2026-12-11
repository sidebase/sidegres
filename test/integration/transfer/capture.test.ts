import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { homePaths, readCaptureFile, readSnapshot, snapshotFiles, snapshotSchema } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { TransferService } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'

const TIMEOUT_MS = 120_000
const STARTED = Date.parse('2026-11-27T10:00:00.000Z')
const dirs = tempDirs('transfer-capture')
const opened: Database[] = []

vi.mock(import('node:fs/promises'), async (original) => {
  const fs = await original()
  return {
    ...fs,
    rename: vi.fn(fs.rename),
    rm: vi.fn(fs.rm),
  }
})

afterEach(async () => {
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

async function offline(clock = () => STARTED) {
  const root = await dirs.create('offline')
  const dataDir = join(root, 'data')
  const homeDir = join(root, 'home')
  const instance = await createPGlite({ dataDir })
  await instance.pglite.exec(`
    CREATE TABLE parent (id serial PRIMARY KEY, name text);
    CREATE TABLE child (id int PRIMARY KEY, parent_id int REFERENCES parent);
    INSERT INTO parent (name) VALUES ('one'), ('two');
    INSERT INTO child VALUES (10, 1);`)
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  opened.push(database)
  const info = vi.fn()
  const warn = vi.fn()
  const transfer = new TransferService({
    database,
    home: { homeDir, dataDir },
    logger: { ...silentLogger, info, warn },
    options: { extensions: [], synchronousCommit: false },
    clock,
  })
  function sql(text: string) {
    return transfer.run('test', {}, () => database.withInstance(pglite => pglite.exec(text)))
  }
  async function rows(text: string) {
    return transfer.run('test', {}, () => database.withInstance(async pglite => (await pglite.query<Record<string, unknown>>(text)).rows))
  }
  return {
    root,
    homeDir,
    transfer,
    sql,
    rows,
    info,
    warn,
  }
}

describe('capture', { timeout: TIMEOUT_MS }, () => {
  it('starts, refuses a second start, restarts and reports its state', async () => {
    const { root, homeDir, transfer, sql, info } = await offline()

    const state = await transfer.captureStart()

    expect(state).toEqual({ baseline: '@capture', startedAt: '2026-11-27T10:00:00.000Z' })
    const { meta } = snapshotFiles(homeDir, '@capture')
    expect(JSON.parse(await readFile(meta, 'utf8'))).toMatchObject({ captureStartedAt: state.startedAt })
    expect(existsSync(homePaths(homeDir).capture)).toBe(false)
    expect(await readSnapshot(homeDir, '@capture')).toMatchObject({ origin: 'capture', rowCount: 3 })
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/^capturing since \d\d:\d\d:\d\d$/))
    expect(await transfer.captureStatus()).toEqual(state)
    await expect(transfer.captureStart()).rejects.toMatchObject({ code: 'CAPTURE_ACTIVE' })
    await sql(`INSERT INTO parent (name) VALUES ('three')`)
    await expect(transfer.captureStart({ restart: true })).resolves.toEqual(state)
    const result = await transfer.captureStop({
      file: join(root, 'since-restart.sql'),
    })
    expect(result.changes).toEqual([])
    expect(await readSnapshot(homeDir, '@capture')).toBeNull()
  })

  it('reads a legacy capture and uses the new baseline when restarted', async () => {
    let now = STARTED
    const { root, homeDir, transfer, sql, rows } = await offline(() => now)
    const started = await transfer.captureStart()
    const files = snapshotFiles(homeDir, '@capture')
    const legacySnapshot = snapshotSchema.parse(JSON.parse(await readFile(files.meta, 'utf8')))
    const legacy = homePaths(homeDir).capture
    await writeFile(files.meta, JSON.stringify(legacySnapshot))
    await writeFile(legacy, JSON.stringify(started))

    expect(await transfer.captureStatus()).toEqual(started)
    await sql(`INSERT INTO parent (name) VALUES ('three')`)
    now += 1000
    const restarted = await transfer.captureStart({ restart: true })
    expect(await transfer.captureStatus()).toEqual(restarted)
    expect(restarted.startedAt).not.toBe(started.startedAt)
    expect(await transfer.snapshotList()).toMatchObject([
      { name: '@capture', rowCount: 4 },
    ])

    await sql(`INSERT INTO parent (name) VALUES ('four')`)
    const delta = await transfer.export({
      file: join(root, 'since-capture.sql'),
      since: '@capture',
    })
    expect(delta.changes).toEqual([
      {
        table: 'public.parent',
        inserted: 1,
        updated: 0,
        deleted: 0,
      },
    ])
    await transfer.reset({ to: '@capture' })
    expect(await rows('SELECT name FROM parent ORDER BY id')).toEqual([
      { name: 'one' },
      { name: 'two' },
      { name: 'three' },
    ])
    await transfer.captureStop({ discard: true })
    expect(await transfer.captureStatus()).toBeNull()
    expect(existsSync(legacy)).toBe(false)
    expect(await readdir(files.dir)).toEqual([])
  })

  it('keeps the original baseline and timestamp when restart publication fails', async () => {
    let now = STARTED
    const { root, homeDir, transfer, sql } = await offline(() => now)
    const original = await transfer.captureStart()
    const baseline = await readSnapshot(homeDir, '@capture')
    const files = snapshotFiles(homeDir, '@capture')
    const before = (await readdir(files.dir)).toSorted()
    await sql(`INSERT INTO parent (name) VALUES ('three')`)

    const legacy = homePaths(homeDir).capture
    const publishTo = existsSync(legacy)
      ? legacy
      : files.meta
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(rename).mockImplementation((from, to) => to === publishTo
      ? Promise.reject(new Error('capture publication failed'))
      : fs.rename(from, to))
    now += 1000
    try {
      await expect(transfer.captureStart({ restart: true })).rejects.toThrow('capture publication failed')
    }
    finally {
      vi.mocked(rename).mockImplementation(fs.rename)
    }

    expect(await transfer.captureStatus()).toEqual(original)
    expect(await readSnapshot(homeDir, '@capture')).toEqual(baseline)
    expect((await readdir(files.dir)).toSorted()).toEqual(before)
    const file = join(root, 'failed-restart.sql')
    const stopped = await transfer.captureStop({ file })
    expect(stopped.changes).toEqual([
      {
        table: 'public.parent',
        inserted: 1,
        updated: 0,
        deleted: 0,
      },
    ])
    expect(await readFile(file, 'utf8')).toContain(`-- baseline: @capture ${original.startedAt}`)
  })

  it('stops by writing the delta, applies to the earlier state and cleans up', async () => {
    const { root, homeDir, transfer, sql, rows } = await offline()
    await transfer.snapshotSave('before')
    await transfer.captureStart()
    await sql(`INSERT INTO parent (name) VALUES ('three'); UPDATE parent SET name = 'uno' WHERE id = 1; DELETE FROM child`)
    const file = join(root, 'd.sql')

    const result = await transfer.captureStop({ file })

    expect(result).toMatchObject({
      operation: 'capture.stop',
      file,
      format: 'delta',
      tableCount: 2,
      rowCount: 3,
    })
    expect(result.changes).toEqual([
      {
        table: 'public.child',
        inserted: 0,
        updated: 0,
        deleted: 1,
      },
      {
        table: 'public.parent',
        inserted: 1,
        updated: 1,
        deleted: 0,
      },
    ])
    expect((await readFile(file, 'utf8')).split('\n')[1]).toBe('-- baseline: @capture 2026-11-27T10:00:00.000Z')
    expect(await transfer.captureStatus()).toBeNull()
    expect(await readSnapshot(homeDir, '@capture')).toBeNull()
    expect(existsSync(snapshotFiles(homeDir, '@capture').archive)).toBe(false)

    await transfer.snapshotRestore('before')
    await transfer.import({ file, mode: 'merge' })
    expect(await rows('SELECT id, name FROM parent ORDER BY id')).toEqual([
      { id: 1, name: 'uno' },
      { id: 2, name: 'two' },
      { id: 3, name: 'three' },
    ])
    expect(await rows('SELECT count(*)::int AS n FROM child')).toEqual([
      { n: 0 },
    ])
    expect(await rows(`SELECT nextval('parent_id_seq')::int AS n`)).toEqual([
      { n: 4 },
    ])
  })

  it('discards, and refuses stop without a capture', async () => {
    const { homeDir, transfer } = await offline()
    await expect(transfer.captureStop()).rejects.toMatchObject({ code: 'CAPTURE_NOT_ACTIVE' })
    const state = await transfer.captureStart()
    await expect(transfer.captureStop({ discard: true, expectedStartedAt: '2026-11-27T09:00:00.000Z' })).rejects.toMatchObject({ code: 'CAPTURE_NOT_ACTIVE' })
    expect(await transfer.captureStatus()).toEqual(state)

    await expect(transfer.captureStop({ discard: true, expectedStartedAt: state.startedAt })).resolves.toMatchObject({ operation: 'capture.stop', file: null })

    expect(await transfer.captureStatus()).toBeNull()
    expect(await readSnapshot(homeDir, '@capture')).toBeNull()
  })

  it('keeps the baseline on SCHEMA_MISMATCH', async () => {
    const { root, homeDir, transfer, sql } = await offline()
    await transfer.captureStart()
    await sql('ALTER TABLE parent ADD COLUMN extra int')
    const file = join(root, 'd.sql')

    await expect(transfer.captureStop({ file })).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH' })

    expect(existsSync(file)).toBe(false)
    expect(await transfer.captureStatus()).not.toBeNull()
    expect(await readSnapshot(homeDir, '@capture')).not.toBeNull()
  })
})

describe('capture edge cases', { timeout: TIMEOUT_MS }, () => {
  it('unpublishes a legacy capture before removing the baseline archive', async () => {
    const { root, homeDir, transfer, warn } = await offline()
    const state = await transfer.captureStart()
    const { meta, archive } = snapshotFiles(homeDir, '@capture')
    const legacy = homePaths(homeDir).capture
    await writeFile(meta, JSON.stringify(snapshotSchema.parse(JSON.parse(await readFile(meta, 'utf8')))))
    await writeFile(legacy, JSON.stringify(state))
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const interrupted = Object.assign(new Error('capture cleanup interrupted'), { code: 'EACCES' })
    vi.mocked(rm).mockImplementation((path, options) => path === archive
      ? Promise.reject(interrupted)
      : fs.rm(path, options))
    const file = join(root, 'legacy.sql')
    try {
      await expect(transfer.captureStop({ file })).resolves.toMatchObject({ operation: 'capture.stop', file })
    }
    finally {
      vi.mocked(rm).mockImplementation(fs.rm)
    }
    expect(existsSync(file)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('capture cleanup interrupted'))
    expect(await transfer.captureStatus()).toBeNull()
    expect(existsSync(legacy)).toBe(false)
    expect(existsSync(archive)).toBe(true)
    await expect(transfer.captureStart()).resolves.toMatchObject({ baseline: '@capture' })
  })

  it('returns the result and warns when cleanup fails after the delta is written', async () => {
    const { root, homeDir, transfer, warn } = await offline()
    await transfer.captureStart()
    const file = join(root, 'd.sql')
    const { meta } = snapshotFiles(homeDir, '@capture')
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const denied = Object.assign(new Error('capture metadata removal denied'), { code: 'EACCES' })
    vi.mocked(rm).mockImplementation((path, options) => path === meta
      ? Promise.reject(denied)
      : fs.rm(path, options))
    try {
      await expect(transfer.captureStop({ file })).resolves.toMatchObject({ operation: 'capture.stop', file })
    }
    finally {
      vi.mocked(rm).mockImplementation(fs.rm)
    }
    expect(existsSync(file)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be cleaned up'))
    expect(await transfer.captureStatus()).not.toBeNull()
    await expect(transfer.captureStop({ discard: true })).resolves.toMatchObject({ file: null })
  })

  it('warns about a corrupt capture.json and treats it as no capture', async () => {
    const { homeDir, transfer, warn } = await offline()
    const capture = homePaths(homeDir).capture
    await mkdir(homeDir, { recursive: true })
    await writeFile(capture, '{ broken')
    expect(await readCaptureFile(homeDir)).toEqual({
      state: null,
      problem: expect.stringContaining('not valid JSON'),
    })
    expect(await transfer.captureStatus()).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`ignoring the capture: ${capture} is not valid JSON`))

    await writeFile(capture, JSON.stringify({ baseline: '@capture', startedAt: 'yesterday' }))
    expect(await readCaptureFile(homeDir)).toEqual({
      state: null,
      problem: expect.stringContaining('not a capture state'),
    })
    await expect(transfer.captureStop()).rejects.toMatchObject({ code: 'CAPTURE_NOT_ACTIVE' })
    await expect(transfer.captureStart()).resolves.toMatchObject({ baseline: '@capture' })
  })
})

describe('export --since', { timeout: TIMEOUT_MS }, () => {
  it('accepts a snapshot name, @import and a .tgz path', async () => {
    const { root, transfer, sql } = await offline()
    await transfer.snapshotSave('base')
    const archive = join(root, 'base.tgz')
    await transfer.export({ file: archive })
    await transfer.import({ file: archive, mode: 'replace' })
    await sql(`INSERT INTO parent (name) VALUES ('three')`)

    for (const since of ['base', '@import', archive]) {
      const file = join(root, `since-${since.replaceAll(/\W/g, '')}.sql`)
      const result = await transfer.export({ file, since })
      expect(result).toMatchObject({ operation: 'export', format: 'delta', file })
      expect(result.changes).toEqual([
        {
          table: 'public.parent',
          inserted: 1,
          updated: 0,
          deleted: 0,
        },
      ])
      const baselineLine = (await readFile(file, 'utf8')).split('\n')[1]
      expect(baselineLine).toEqual(since === archive
        ? `-- baseline: ${archive}`
        : expect.stringMatching(new RegExp(`^-- baseline: ${since} \\d{4}-`)))
    }
  })

  it('reports missing baselines and conflicting flags', async () => {
    const { root, transfer } = await offline()
    const file = join(root, 'd.sql')
    await expect(transfer.export({ file, since: 'nothing' })).rejects.toMatchObject({ code: 'BASELINE_NOT_FOUND' })
    await expect(transfer.export({
      file,
      since: join(root, 'missing.tgz'),
    })).rejects.toMatchObject({ code: 'BASELINE_NOT_FOUND' })
    await expect(transfer.export({ file, since: '@capture' })).rejects.toMatchObject({ code: 'BASELINE_NOT_FOUND' })
    await expect(transfer.export({
      file: join(root, 'd.tgz'),
      since: '@import',
    })).rejects.toMatchObject({ code: 'USAGE' })
    await expect(transfer.export({ file, since: '@import', onlyStructure: true })).rejects.toMatchObject({ code: 'USAGE' })
  })
})
