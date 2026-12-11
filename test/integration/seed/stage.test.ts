import type { Logger } from '../../../src/logger.ts'
import type { SeedDb } from '../../../src/seed/define.ts'
import type { BuildSeedOptions } from '../../../src/seed/stage.ts'
import type { OperationOptions } from '../../../src/transfer/index.ts'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import net from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { join } from 'pathe'
import pg from 'pg'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { MEMORY_DATA_DIR } from '../../../src/defaults.ts'
import { SidegresError } from '../../../src/errors.ts'
import { discardSwap, swapPaths } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { runAfter } from '../../../src/seed/after.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { buildSeed } from '../../../src/seed/stage.ts'
import { TransferService } from '../../../src/transfer/index.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('seed-stage')
/** Several PGlite boots per test; slow when the whole suite runs in parallel. */
const HEAVY_TIMEOUT_MS = 90_000

afterAll(() => dirs.cleanup())

const STRUCTURE = `
SELECT pg_catalog.set_config('search_path', '', false);
CREATE TABLE public.item (id integer PRIMARY KEY, label text);
`
const DATA = `
BEGIN;
INSERT INTO item (id, label) VALUES (1, current_setting('demo.label', true)), (2, 'b');
COMMIT;
`

async function setup(memory = false, logger: Logger = silentLogger) {
  const root = await dirs.create('stage')
  const seedDir = join(root, 'seed')
  await mkdir(seedDir)
  await writeFile(join(seedDir, 'structure.sql'), STRUCTURE)
  await writeFile(join(seedDir, 'data.sql'), DATA)
  await writeFile(join(seedDir, 'broken.sql'), 'INSERT INTO missing_table VALUES (1);')
  const dataDir = memory
    ? MEMORY_DATA_DIR
    : join(root, 'data')
  const instance = await createPGlite(memory
    ? {}
    : { dataDir })
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new TransferService({
    database,
    home: {
      homeDir: join(root, 'home'),
      dataDir,
    },
    logger,
    options: { extensions: [], synchronousCommit: false },
  })
  return {
    root,
    seedDir,
    dataDir,
    database,
    transfer,
  }
}

type Setup = Awaited<ReturnType<typeof setup>>

function resolved(target: Setup) {
  return {
    dir: target.seedDir,
    version: 'local',
    manifestSha256: null,
    fromCache: false,
  }
}

function seed(apply: (db: SeedDb) => Promise<void>) {
  return defineSeed({
    label: 'acme/app-testdata',
    resolve: async () => ({ dir: '.', version: 'local' }),
    apply: async ctx => apply(ctx.db),
  })
}

async function standardApply(db: SeedDb) {
  await db.import('structure.sql', { mode: 'replace' })
  await db.import('data.sql', {
    mode: 'merge',
    settings: { 'demo.label': 'from-setting' },
  })
}

function build(target: Setup, options: Omit<BuildSeedOptions, 'resolved' | 'params'>, operation: OperationOptions = {}) {
  return target.transfer.runScoped('seed', operation, context => buildSeed(target.transfer, context, {
    resolved: resolved(target),
    params: {},
    ...options,
  }))
}

async function rejection(promise: Promise<unknown>): Promise<SidegresError> {
  try {
    await promise
  }
  catch (error) {
    if (error instanceof SidegresError)
      return error
    throw error
  }
  throw new Error('expected a rejection')
}

async function withClient<T>(url: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  try {
    return await fn(client)
  }
  finally {
    await client.end().catch(() => {})
  }
}

function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1')
    socket.once('connect', () => {
      socket.destroy()
      resolve(false)
    })
    socket.once('error', () => resolve(true))
  })
}

async function close(target: Setup) {
  await target.database.close()
}

const PG_MAIN = createRequire(import.meta.url).resolve('pg')

/** A real `after` command: a node script that renames `item.label` via pg and leaves a marker file. */
async function renameScript(target: Setup) {
  const marker = join(target.root, 'after-ran')
  const script = join(target.root, 'after.cjs')
  await writeFile(script, `
const { writeFileSync } = require('node:fs')
const pg = require(${JSON.stringify(PG_MAIN)})
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
client.connect()
  .then(() => client.query('ALTER TABLE public.item RENAME COLUMN label TO title'))
  .then(() => writeFileSync(${JSON.stringify(marker)}, 'ran'))
  .finally(() => client.end())
`)
  return {
    marker,
    runAfter: (url: string) => runAfter({
      after: ['node', script],
      url,
      dir: target.seedDir,
      cwd: target.root,
      params: {},
      signal: new AbortController().signal,
      logger: silentLogger,
    }),
  }
}

async function labels(db: SeedDb) {
  return db.query<{ label: string | null }>('SELECT label FROM item ORDER BY id')
}

describe('buildSeed', () => {
  it('stages on disk: session reset between steps, verify, after via pg, counts', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      let stageDb: SeedDb | undefined
      const urls: (string | null)[] = []
      const phases: string[] = []
      const result = await build(target, {
        definition: seed(async (db) => {
          stageDb = db
          urls.push(db.url)
          await standardApply(db)
          await db.exec(`SET search_path = ''; SET demo.leak = 'apply'`)
        }),
        runAfter: async (url) => {
          urls.push(stageDb?.url ?? null)
          await withClient(url, async (client) => {
            await client.query('CREATE TABLE after_made (id int)')
            await client.query('INSERT INTO after_made VALUES (1), (2), (3)')
            await client.query(`SET search_path = ''`)
          })
          return 42
        },
        verify: async (db) => {
          urls.push(db.url)
          // Unqualified on purpose: the apply session's `search_path` must not leak into verify.
          const rows = await db.query<{ count: number, leak: string | null }>(`SELECT count(*)::int AS count, current_setting('demo.leak', true) AS leak FROM item`)
          return [
            { id: 'items', title: 'two items', ok: rows[0]?.count === 2 },
            { id: 'reset', title: 'no apply setting', ok: !rows[0]?.leak },
          ]
        },
      }, {
        onProgress: event => phases.push(event.phase),
      })
      expect(urls[0]).toBeNull()
      expect(urls[1]).toBeNull()
      expect(urls[2]).toMatch(/^postgres:\/\/postgres@127\.0\.0\.1:\d+\/postgres$/)
      expect(phases.filter(phase => phase === 'checks' || phase === 'after')).toEqual(['checks', 'after'])
      expect(result.afterDurationMs).toBe(42)
      expect(result.verify).toEqual({ total: 2, failed: [] })
      expect(result.built).toMatchObject({
        kind: 'directory',
        path: swapPaths(target.dataDir).next,
        tableCount: 2,
        rowCount: 5,
      })
      expect(result.built.sizeBytes).toBe(STRUCTURE.length + DATA.length)

      if (result.built.kind !== 'directory')
        throw new Error('expected a directory build')
      const staged = await createPGlite({ dataDir: result.built.path })
      try {
        expect((await staged.pglite.query('SELECT id, label FROM public.item ORDER BY id')).rows).toEqual([
          { id: 1, label: 'from-setting' },
          { id: 2, label: 'b' },
        ])
        expect((await staged.pglite.query('SELECT count(*)::int AS count FROM public.after_made')).rows).toEqual([
          { count: 3 },
        ])
      }
      finally {
        await staged.pglite.close()
      }
      await discardSwap(target.dataDir)
    }
    finally {
      await close(target)
    }
  })

  it('keeps the instance open in memory mode', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup(true)
    try {
      const result = await build(target, {
        definition: seed(standardApply),
      })
      expect(result.afterDurationMs).toBeNull()
      expect(result.verify).toBeNull()
      if (result.built.kind !== 'memory')
        throw new Error('expected a memory build')
      try {
        expect((await result.built.instance.pglite.query('SELECT count(*)::int AS count FROM item')).rows).toEqual([
          { count: 2 },
        ])
      }
      finally {
        await result.built.instance.pglite.close()
      }
    }
    finally {
      await close(target)
    }
  })

  it('supports exec and query with settings, each followed by a session reset', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup(true)
    try {
      const seen: unknown[] = []
      const result = await build(target, {
        definition: seed(async (db) => {
          await db.exec(`CREATE TABLE t (v text); SET search_path = ''`)
          await db.exec(`INSERT INTO t VALUES (current_setting('demo.v', true))`, {
            settings: { 'demo.v': 'x' },
          })
          seen.push(await db.query('SELECT v FROM t'))
          seen.push(await db.query(`SELECT current_setting('demo.v', true) AS v`))
          seen.push(await db.query(`SELECT current_setting('demo.v', true) AS v`, [], {
            settings: { 'demo.v': 'y' },
          }))
        }),
      })
      expect(seen).toEqual([
        [
          { v: 'x' },
        ],
        [
          { v: '' },
        ],
        [
          { v: 'y' },
        ],
      ])
      if (result.built.kind === 'memory')
        await result.built.instance.pglite.close()
    }
    finally {
      await close(target)
    }
  })

  it('refuses transaction control in hook SQL before running it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const error = await rejection(build(target, {
        definition: seed(async (db) => {
          await db.exec('CREATE TABLE t (v int); COMMIT')
        }),
      }))
      expect(error.message).toContain('must not control the transaction')
    }
    finally {
      await close(target)
    }
  })

  it('rejects replace after the first call and discards the staged directory', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const error = await rejection(build(target, {
        definition: seed(async (db) => {
          await db.import('structure.sql', { mode: 'replace' })
          await db.import('data.sql', { mode: 'replace' })
        }),
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ phase: 'apply', file: 'data.sql' })
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('maps a failing step to SEED_FAILED with the file', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const error = await rejection(build(target, {
        definition: seed(async (db) => {
          await db.import('structure.sql', { mode: 'replace' })
          await db.import('broken.sql')
        }),
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ phase: 'apply', file: 'broken.sql' })
      expect(error.message).toContain('missing_table')
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('names the failing file when imports run in parallel', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const error = await rejection(build(target, {
        definition: seed(async (db) => {
          await db.import('structure.sql', { mode: 'replace' })
          await Promise.all([
            db.import('broken.sql'),
            db.import('data.sql'),
          ])
        }),
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toEqual({ phase: 'apply', file: 'broken.sql' })
      expect(error.message).toContain('in broken.sql')
      expect(error.message).toContain('missing_table')
    }
    finally {
      await close(target)
    }
  })

  it('closes the wire server and its clients before discarding on after failure', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      let port = 0
      let ended: Promise<void> | undefined
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        runAfter: async (url) => {
          port = Number(new URL(url).port)
          const client = new pg.Client({ connectionString: url })
          ended = new Promise<void>((resolve) => {
            client.on('error', () => resolve())
            client.on('end', () => resolve())
          })
          await client.connect()
          await client.query('BEGIN')
          await client.query('INSERT INTO item VALUES (9, \'open\')')
          throw new SidegresError('SEED_FAILED', 'migration failed', {
            details: { phase: 'after', afterOutput: 'boom', exitCode: 1 },
          })
        },
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ phase: 'after', afterOutput: 'boom' })
      await ended
      expect(await refuses(port)).toBe(true)
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('keeps the after error when cleanup fails too', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const warnings: string[] = []
    const target = await setup(false, {
      ...silentLogger,
      warn: message => warnings.push(message),
    })
    try {
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        runAfter: async () => {
          const exec = PGlite.prototype.exec
          vi.spyOn(PGlite.prototype, 'exec').mockImplementation(function (this: PGlite, query, options) {
            return query.startsWith('SET SESSION AUTHORIZATION')
              ? Promise.reject(new Error('reset broke'))
              : exec.call(this, query, options)
          })
          throw new SidegresError('SEED_FAILED', 'migration failed', {
            details: { phase: 'after', afterOutput: 'kept', exitCode: 2 },
          })
        },
      }))
      expect(error.message).toBe('migration failed')
      expect(error.details).toMatchObject({ phase: 'after', afterOutput: 'kept', exitCode: 2 })
      expect(warnings.some(message => message.includes('could not reset the session'))).toBe(true)
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      vi.restoreAllMocks()
      await close(target)
    }
  })

  it('fails with SEED_VERIFY_FAILED on failing rows', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        verify: async () => [
          { id: 'a', title: 'ok check', ok: true },
          { id: 'b', title: 'failing check', ok: false },
        ],
      }))
      expect(error.code).toBe('SEED_VERIFY_FAILED')
      expect(error.details).toEqual({
        total: 2,
        failed: [
          { id: 'b', title: 'failing check', ok: false },
        ],
      })
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('verifies the release schema before after migrates it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const after = await renameScript(target)
      const result = await build(target, {
        definition: seed(standardApply),
        runAfter: after.runAfter,
        verify: async (db) => {
          const rows = await labels(db)
          return [
            { id: 'label', title: 'label column', ok: rows[0]?.label === 'from-setting' },
          ]
        },
      })
      expect(result.verify).toEqual({ total: 1, failed: [] })
      expect(existsSync(after.marker)).toBe(true)
      if (result.built.kind !== 'directory')
        throw new Error('expected a directory build')
      const staged = await createPGlite({ dataDir: result.built.path })
      try {
        expect((await staged.pglite.query('SELECT title FROM public.item ORDER BY id')).rows).toEqual([
          { title: 'from-setting' },
          { title: 'b' },
        ])
      }
      finally {
        await staged.pglite.close()
      }
      await discardSwap(target.dataDir)
    }
    finally {
      await close(target)
    }
  })

  it('runs after without verify when verify is off', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const after = await renameScript(target)
      const result = await build(target, {
        definition: seed(standardApply),
        runAfter: after.runAfter,
      })
      expect(result.verify).toBeNull()
      expect(existsSync(after.marker)).toBe(true)
      await discardSwap(target.dataDir)
    }
    finally {
      await close(target)
    }
  })

  const stopCases: { name: string, code: string, details: Record<string, unknown>, verify: NonNullable<BuildSeedOptions['verify']> }[] = [
    {
      name: 'failing rows',
      code: 'SEED_VERIFY_FAILED',
      details: { total: 1 },
      verify: async () => [
        { id: 'a', title: 'failing check', ok: false },
      ],
    },
    {
      name: 'a throwing query',
      code: 'SEED_FAILED',
      details: { phase: 'verify' },
      verify: async db => db.query('SELECT * FROM nope').then(() => []),
    },
  ]

  it.each(stopCases)('stops before after on $name', { timeout: HEAVY_TIMEOUT_MS }, async ({ code, details, verify }) => {
    const target = await setup()
    try {
      const after = await renameScript(target)
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        runAfter: after.runAfter,
        verify,
      }))
      expect(error.code).toBe(code)
      expect(error.details).toMatchObject(details)
      expect(existsSync(after.marker)).toBe(false)
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('aborts between two apply steps and leaves no staged directory', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const controller = new AbortController()
      const error = await rejection(build(target, {
        definition: seed(async (db) => {
          await db.import('structure.sql', { mode: 'replace' })
          controller.abort()
          await db.import('data.sql')
        }),
      }, { signal: controller.signal }))
      expect(error.code).toBe('ABORTED')
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('reports ABORTED when a hook surfaces the abort as another error', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const controller = new AbortController()
      const error = await rejection(build(target, {
        definition: defineSeed({
          label: 'acme/app-testdata',
          resolve: async () => ({ dir: '.', version: 'local' }),
          apply: async (ctx) => {
            controller.abort()
            ctx.signal.throwIfAborted()
          },
        }),
      }, { signal: controller.signal }))
      expect(error.code).toBe('ABORTED')
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('keeps a real seed error even when the signal was aborted meanwhile', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const controller = new AbortController()
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        runAfter: async () => {
          controller.abort()
          throw new SidegresError('SEED_FAILED', 'migration failed', {
            details: { phase: 'after', afterOutput: 'out', exitCode: 1 },
          })
        },
      }, { signal: controller.signal }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ afterOutput: 'out' })
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })

  it('aborts during after and leaves no staged directory', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const controller = new AbortController()
      const error = await rejection(build(target, {
        definition: seed(standardApply),
        runAfter: async () => {
          controller.abort()
          return 1
        },
      }, { signal: controller.signal }))
      expect(error.code).toBe('ABORTED')
      expect(existsSync(swapPaths(target.dataDir).next)).toBe(false)
    }
    finally {
      await close(target)
    }
  })
})
