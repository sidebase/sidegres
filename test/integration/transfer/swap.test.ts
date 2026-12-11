import type { SidegresServer } from '../../../src/index.ts'
import type { SwapStep, TransferService } from '../../../src/transfer/index.ts'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, rename, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { discardSwap, recoverSwap, swapPaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { countRows, TransferService as Service, withTempInstance } from '../../../src/transfer/index.ts'
import { startTestServer } from '../../helpers/server.ts'
import { tempDirs } from '../home/helpers.ts'

const CHILD = fileURLToPath(new URL('../../helpers/swapChild.ts', import.meta.url))
const dirs = tempDirs('transfer-swap')
const servers: SidegresServer[] = []
const clients: pg.Client[] = []
const opened: Database[] = []

/** Several PGlite boots per test; slow when the whole suite runs in parallel. */
const SWAP_TEST_TIMEOUT_MS = 90_000
let file = ''

beforeAll(async () => {
  file = await archiveWith('new')
}, SWAP_TEST_TIMEOUT_MS)

afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.end().catch(() => {})))
  await Promise.all(servers.splice(0).map(server => server.close()))
  await Promise.all(opened.splice(0).map(database => database.close()))
})

afterAll(() => dirs.cleanup())

/** Archive of a database whose table `marker` holds the single row `value`. */
async function archiveWith(value: string): Promise<string> {
  const root = await dirs.create('source')
  const dataDir = join(root, 'data')
  const instance = await createPGlite({ dataDir })
  await instance.pglite.exec(`CREATE TABLE marker (value text); INSERT INTO marker VALUES ('${value}')`)
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new Service({
    database,
    home: { homeDir: `${dataDir}.sidegres`, dataDir },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  const target = join(root, `${value}.tgz`)
  try {
    await transfer.export({ file: target })
  }
  finally {
    await database.close()
  }
  return target
}

async function seedDir(dataDir: string, value: string) {
  await withTempInstance({ dataDir }, async ({ pglite }) => {
    await pglite.exec(`CREATE TABLE marker (value text); INSERT INTO marker VALUES ('${value}')`)
  })
}

async function valueIn(dataDir: string) {
  return withTempInstance({ dataDir }, async ({ pglite }) => {
    const { rows } = await pglite.query<{ value: string }>('SELECT value FROM marker')
    return rows.map(row => row.value)
  })
}

async function connect(url: string) {
  const client = new pg.Client({ connectionString: url })
  const errors: Array<{ code?: string }> = []
  client.on('error', (error: Error & { code?: string }) => {
    errors.push({ code: error.code })
  })
  clients.push(client)
  await client.connect()
  return { client, errors }
}

async function marker(client: pg.Client) {
  const { rows } = await client.query<{ value: string }>('SELECT value FROM marker')
  return rows.map(row => row.value)
}

function replace(transfer: TransferService, file: string, onStep?: (step: SwapStep) => void) {
  return transfer.run('import', {}, context => transfer.replaceFromArchive(context, file, { failureCode: 'IMPORT_FAILED', onStep }))
}

async function fileServer() {
  const root = await dirs.create('server')
  const dataDir = join(root, 'data')
  await seedDir(dataDir, 'old')
  const server = await startTestServer({
    dataDir,
    dir: join(root, 'home'),
  })
  servers.push(server)
  return { server, root, dataDir }
}

describe('swap', { timeout: SWAP_TEST_TIMEOUT_MS }, () => {
  it('closes connected clients with 57P01; after reconnecting they see the new data', async () => {
    const { server, root } = await fileServer()
    const { client, errors } = await connect(server.url)
    expect(await marker(client)).toEqual(['old'])

    await expect(replace(server.transfer, file)).resolves.toMatchObject({ tableCount: 1, rowCount: 1 })
    await expect.poll(() => errors.map(error => error.code)).toContain('57P01')

    const again = await connect(server.url)
    expect(await marker(again.client)).toEqual(['new'])
    expect((await readdir(root)).sort()).toEqual(['data', 'data.sidegres.lock', 'home'])
    expect((await server.status()).lock.owner).toBeNull()
  })

  it('never runs a statement of a closed connection that waited for the lock on the new data', async () => {
    const { server } = await fileServer()
    const { client } = await connect(server.url)
    let pending: Promise<unknown> | null = null
    await server.transfer.run('import', {}, async (context) => {
      pending = client.query('INSERT INTO marker VALUES (\'ghost\')').catch((error: unknown) => error)
      await expect.poll(async () => (await server.status()).lock.waiting).toBe(1)
      return server.transfer.replaceFromArchive(context, file, { failureCode: 'IMPORT_FAILED' })
    })
    expect(await pending).toBeInstanceOf(Error)
    const again = await connect(server.url)
    expect(await marker(again.client)).toEqual(['new'])
  })

  it('lets a connection that arrives during the swap wait and see the new data', async () => {
    const { server } = await fileServer()
    let during: Promise<string[]> | null = null
    await replace(server.transfer, file, (step) => {
      if (step === 'renamed-old') {
        during = connect(server.url).then(({ client }) => marker(client))
      }
    })
    expect(during).not.toBeNull()
    expect(await during).toEqual(['new'])
  })

  it.each([
    'connections-closed',
    'old-closed',
    'renamed-old',
    'renamed-new',
  ] as const)('restores and reopens the old data after a failure at %s', async (failAt) => {
    const { server, root } = await fileServer()
    await expect(replace(server.transfer, file, (step) => {
      if (step === failAt) {
        throw new Error(`injected at ${step}`)
      }
    })).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      message: expect.stringContaining(`injected at ${failAt}`),
    })
    expect(server.transfer.database.hasInstance).toBe(true)
    expect((await readdir(root)).sort()).toEqual(['data', 'data.sidegres.lock', 'home'])
    const { client } = await connect(server.url)
    expect(await marker(client)).toEqual(['old'])
    expect((await server.status()).lock.owner).toBeNull()
  })

  it('swaps instances in memory mode and keeps shadow-database connections open', async () => {
    const server = await startTestServer()
    servers.push(server)
    const main = await connect(server.url)
    await main.client.query('CREATE TABLE marker (value text); INSERT INTO marker VALUES (\'old\')')
    if (server.shadowUrl === null) {
      throw new Error('expected a shadow database')
    }
    const shadow = await connect(server.shadowUrl)
    await shadow.client.query('CREATE TABLE s (id int)')

    await replace(server.transfer, file)
    await expect.poll(() => main.errors.map(error => error.code)).toContain('57P01')
    const again = await connect(server.url)
    expect(await marker(again.client)).toEqual(['new'])
    await expect(shadow.client.query('SELECT count(*) FROM s')).resolves.toMatchObject({ rowCount: 1 })
    expect(shadow.errors).toEqual([])
  })

  it('works offline without a connection registry', async () => {
    const root = await dirs.create('offline')
    const dataDir = join(root, 'data')
    await seedDir(dataDir, 'old')
    const database = new Database(await createPGlite({ dataDir }), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    opened.push(database)
    const transfer = new Service({
      database,
      home: { homeDir: `${dataDir}.sidegres`, dataDir },
      logger: silentLogger,
      options: { extensions: [], synchronousCommit: false },
    })
    await replace(transfer, file)
    const rows = await transfer.run('check', {}, () => database.withInstance(pglite => countRows(pglite)))
    expect(rows).toBe(1)
    expect(await readdir(root)).toEqual(['data'])
  })

  it('does not swap when aborted before connections are closed', async () => {
    const { server, root } = await fileServer()
    const { client, errors } = await connect(server.url)
    const controller = new AbortController()
    await expect(server.transfer.run('import', {
      signal: controller.signal,
      onProgress: (event) => {
        if (event.phase === 'swap') {
          controller.abort()
        }
      },
    }, context => server.transfer.replaceFromArchive(context, file, { failureCode: 'IMPORT_FAILED' }))).rejects.toMatchObject({ code: 'ABORTED' })
    expect(await marker(client)).toEqual(['old'])
    expect(errors).toEqual([])
    expect((await readdir(root)).sort()).toEqual(['data', 'data.sidegres.lock', 'home'])
  })
})

describe('swap after a failed rollback', { timeout: SWAP_TEST_TIMEOUT_MS }, () => {
  function failingRename(from: string, to: string) {
    return async (source: string, target: string) => {
      if (source === from && target === to) {
        throw Object.assign(new Error(`injected rename failure ${source} -> ${target}`), { code: 'EIO' })
      }
      await rename(source, target)
    }
  }

  it('refuses further swaps and keeps the previous database for recovery', async () => {
    const { server, dataDir } = await fileServer()
    const { previous } = swapPaths(dataDir)
    const transfer = server.transfer
    await expect(transfer.run('import', {}, context => transfer.replaceFromArchive(context, file, {
      failureCode: 'IMPORT_FAILED',
      onStep: (step) => {
        if (step === 'renamed-new') {
          throw new Error('injected at renamed-new')
        }
      },
      rename: failingRename(previous, dataDir),
    }))).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { rollbackFailed: true },
    })
    expect(transfer.database.hasInstance).toBe(false)
    expect(existsSync(dataDir)).toBe(false)
    expect(existsSync(previous)).toBe(true)

    await expect(replace(transfer, file)).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { restartRequired: true },
    })
    expect(existsSync(dataDir)).toBe(false)
    expect(existsSync(previous)).toBe(true)
    expect(transfer.database.hasInstance).toBe(false)

    servers.splice(0)
    await server.close()
    await recoverSwap(dataDir)
    expect(await valueIn(dataDir)).toEqual(['old'])
  })

  it('does not open a data directory that vanished during the swap', async () => {
    const root = await dirs.create('vanished')
    const dataDir = join(root, 'data')
    await seedDir(dataDir, 'old')
    const database = new Database(await createPGlite({ dataDir }), {
      options: { borrowAfterMs: 0, backgroundTasks: false },
      logger: silentLogger,
    })
    opened.push(database)
    const transfer = new Service({
      database,
      home: { homeDir: `${dataDir}.sidegres`, dataDir },
      logger: silentLogger,
      options: { extensions: [], synchronousCommit: false },
    })
    const stolen = join(root, 'stolen')
    await expect(transfer.run('import', {}, context => transfer.replaceFromArchive(context, file, {
      failureCode: 'IMPORT_FAILED',
      rename: async (source, target) => {
        if (source === dataDir && target === swapPaths(dataDir).previous) {
          await rename(source, stolen)
          throw Object.assign(new Error('injected ENOENT'), { code: 'ENOENT' })
        }
        await rename(source, target)
      },
    }))).rejects.toMatchObject({
      code: 'IMPORT_FAILED',
      details: { rollbackFailed: true },
    })
    expect(existsSync(dataDir)).toBe(false)
    expect(database.hasInstance).toBe(false)
    expect(await valueIn(stolen)).toEqual(['old'])
  })

  it('preserves another live database and an offline neighbor across start and replacements', async () => {
    const root = await dirs.create('neighbors')
    const dataDir = join(root, 'data')
    const next = `${dataDir}.next`
    const previous = `${dataDir}.previous`
    await seedDir(dataDir, 'old')
    await seedDir(next, 'next-neighbor')
    await seedDir(previous, 'previous-neighbor')
    const neighbor = await startTestServer({ dataDir: next })
    servers.push(neighbor)
    const server = await startTestServer({ dataDir })
    servers.push(server)
    const connection = await connect(neighbor.url)
    await server.transfer.reset({})
    const sql = join(root, 'replacement.sql')
    await writeFile(sql, 'CREATE TABLE replacement (number int);')
    await server.transfer.import({ file: sql, mode: 'replace', noBaseline: true })
    await replace(server.transfer, file)
    const { client } = await connect(server.url)
    expect(await marker(client)).toEqual(['new'])
    expect(await marker(connection.client)).toEqual(['next-neighbor'])
    expect(await valueIn(previous)).toEqual(['previous-neighbor'])
  })
})

describe('swap interrupted by a killed process', { timeout: SWAP_TEST_TIMEOUT_MS }, () => {
  function runChild(dataDir: string, archive: string, exitAt: SwapStep) {
    return new Promise<NodeJS.Signals | null>((resolve, reject) => {
      const child = spawn(process.execPath, [CHILD, dataDir, archive, exitAt], {
        stdio: ['ignore', 'ignore', 'inherit'],
      })
      child.on('error', reject)
      child.on('exit', (_code, signal) => resolve(signal))
    })
  }

  it('recovers the old data when killed between the two renames', async () => {
    const root = await dirs.create('killed')
    const dataDir = join(root, 'data')
    await seedDir(dataDir, 'old')
    expect(await runChild(dataDir, file, 'renamed-old')).toBe('SIGKILL')
    expect(existsSync(dataDir)).toBe(false)
    const paths = swapPaths(dataDir)
    expect(existsSync(paths.previous)).toBe(true)
    expect(existsSync(paths.next)).toBe(true)
    expect(await recoverSwap(dataDir)).toEqual({ restoredPrevious: true, removedNext: true })
    expect(await valueIn(dataDir)).toEqual(['old'])
  })

  it('keeps both copies until it opens the new data after both renames', async () => {
    const root = await dirs.create('killed')
    const dataDir = join(root, 'data')
    await seedDir(dataDir, 'old')
    expect(await runChild(dataDir, file, 'renamed-new')).toBe('SIGKILL')
    const paths = swapPaths(dataDir)
    expect(await recoverSwap(dataDir)).toEqual({ restoredPrevious: false, removedNext: false, pendingPrevious: paths.previous })
    await expect(discardSwap(dataDir)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(await valueIn(paths.previous)).toEqual(['old'])

    const server = await startTestServer({ dataDir })
    servers.push(server)
    const { client } = await connect(server.url)
    expect(await marker(client)).toEqual(['new'])
    expect(existsSync(paths.work)).toBe(false)
  })
})
