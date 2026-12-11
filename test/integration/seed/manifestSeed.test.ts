import type { PGliteInstance } from '../../../src/database/index.ts'
import type { ResolveContext, ResolvedSeed, SeedDb, SeedDefinition, SeedHome, SeedImportOptions, SeedSqlOptions } from '../../../src/seed/define.ts'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createPGlite, Database } from '../../../src/database/index.ts'
import { MEMORY_DATA_DIR } from '../../../src/defaults.ts'
import { SidegresError } from '../../../src/errors.ts'
import { seedFilesDir } from '../../../src/home/index.ts'
import { localDir as publicLocalDir } from '../../../src/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { resolveParams } from '../../../src/seed/params.ts'
import { buildSeed } from '../../../src/seed/stage.ts'
import { applySql, TransferService } from '../../../src/transfer/index.ts'
import { copySeedFiles } from '../../helpers/seedFiles.ts'
import { tempDirs } from '../home/helpers.ts'

const dirs = tempDirs('seed-manifest')
const HEAVY_TIMEOUT_MS = 90_000
const FIXTURE = join(import.meta.dirname, '../../fixtures/seed/basic')

afterAll(() => dirs.cleanup())

const manifestFile = z.looseObject({
  sidegres: z.record(z.string(), z.unknown()),
})

async function setup() {
  const root = await dirs.create('manifest')
  const configDir = join(root, 'project')
  await mkdir(configDir)
  await cp(FIXTURE, join(configDir, 'testdata'), { recursive: true })
  const instance = await createPGlite({})
  const database = new Database(instance, {
    options: { borrowAfterMs: 0, backgroundTasks: false },
    logger: silentLogger,
  })
  const transfer = new TransferService({
    database,
    home: {
      homeDir: join(root, 'home'),
      dataDir: MEMORY_DATA_DIR,
    },
    logger: silentLogger,
    options: { extensions: [], synchronousCommit: false },
  })
  return {
    root,
    configDir,
    homeDir: join(root, 'home'),
    seedDir: join(configDir, 'testdata'),
    database,
    transfer,
  }
}

type Setup = Awaited<ReturnType<typeof setup>>

function resolveContext(configDir: string): ResolveContext {
  return {
    offline: false,
    signal: new AbortController().signal,
    progress: () => {},
    logger: silentLogger,
    configDir,
  }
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

/** Minimal live `SeedDb` on an open instance (the real one comes with the seed service). */
function liveDb(instance: PGliteInstance): SeedDb {
  const { pglite } = instance
  async function inTransaction<T>(options: SeedSqlOptions, fn: () => Promise<T>) {
    await pglite.exec(options.readOnly === true
      ? 'BEGIN READ ONLY'
      : 'BEGIN')
    try {
      for (const [name, value] of Object.entries(options.settings ?? {}))
        await pglite.query('SELECT set_config($1, $2, true)', [name, value])
      const result = await fn()
      await pglite.exec(options.readOnly === true
        ? 'ROLLBACK'
        : 'COMMIT')
      return result
    }
    catch (error) {
      await pglite.exec('ROLLBACK').catch(() => {})
      throw error
    }
    finally {
      await pglite.exec(instance.sessionResetSql)
    }
  }
  return {
    url: null,
    async import(file: string, options: SeedImportOptions = {}) {
      try {
        await applySql(pglite, file, {
          context: {
            signal: new AbortController().signal,
            progress: () => {},
            checkAborted: () => {},
            elapsedMs: () => 0,
          },
          settings: options.settings,
        })
      }
      finally {
        await pglite.exec(instance.sessionResetSql)
      }
    },
    exec: (sql, options = {}) => inTransaction(options, async () => {
      await pglite.exec(sql)
    }),
    query: async <T>(sql: string, params?: unknown[], options: SeedSqlOptions = {}) => inTransaction(options, async () => (await pglite.query<T>(sql, params)).rows),
  }
}

async function stage(target: Setup, definition: SeedDefinition, configValues: Record<string, unknown> = {}) {
  const resolved = await definition.resolve(resolveContext(target.configDir))
  const params = await resolveParams({ schema: resolved.manifest?.params, configValues })
  const result = await target.transfer.runScoped('seed', {}, context => buildSeed(target.transfer, context, {
    definition,
    resolved,
    params,
    verify: db => definition.verify?.({
      dir: resolved.dir,
      resolved,
      params,
      db,
      signal: context.signal,
      progress: context.progress,
      logger: silentLogger,
    }) ?? Promise.resolve([]),
  }))
  if (result.built.kind !== 'memory')
    throw new Error('expected a memory build')
  return {
    resolved,
    params,
    result,
    instance: result.built.instance,
  }
}

async function rows(instance: PGliteInstance, sql: string) {
  return (await instance.pglite.query(sql)).rows
}

async function editManifest(target: Setup, edit: (manifest: z.infer<typeof manifestFile>) => void) {
  const file = join(target.seedDir, 'manifest.json')
  const manifest = manifestFile.parse(JSON.parse(await readFile(file, 'utf8')))
  edit(manifest)
  await writeFile(file, JSON.stringify(manifest))
}

describe('localDir + manifestSeed', () => {
  it('is exported from sidegres', () => {
    expect(publicLocalDir).toBe(localDir)
  })

  it('resolves relative to the config directory with manifest data', async () => {
    const target = await setup()
    try {
      const definition = localDir('./testdata', {
        params: { 'demo.target_date': null },
        auto: 'if-empty',
      })
      expect(definition.sourceId).toBe('dir:testdata')
      expect(definition.label).toBe('local:./testdata')
      expect(definition.auto).toBe('if-empty')
      expect(definition.paramValues).toEqual({ 'demo.target_date': null })
      const resolved: ResolvedSeed = await definition.resolve(resolveContext(target.configDir))
      expect(resolved.dir).toBe(target.seedDir)
      expect(resolved.version).toBe('v2026.01.05-test')
      expect(resolved.manifestSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(resolved.fromCache).toBe(false)
      expect(resolved.manifest).toMatchObject({
        refreshOn: ['demo.target_date'],
        requires: { pgMajor: 16, extensions: [] },
        files: { refresh: 'refresh.sql', verify: 'verify.sql' },
      })
      expect(resolved.manifest?.staleQuery).toContain('anchor_date')
    }
    finally {
      await target.database.close()
    }
  })

  it('uses an absolute path as sourceId and defaults version to local', async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.version
      })
      const definition = localDir(target.seedDir)
      expect(definition.sourceId).toBe(`dir:${target.seedDir}`)
      expect((await definition.resolve(resolveContext('/elsewhere'))).version).toBe('local')
    }
    finally {
      await target.database.close()
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('reports an unreadable seed dir with its cause, not as missing', async () => {
    const target = await setup()
    const locked = join(target.configDir, 'locked')
    await mkdir(join(locked, 'testdata'), { recursive: true })
    await chmod(locked, 0o000)
    try {
      const error = await rejection(localDir('./locked/testdata').resolve(resolveContext(target.configDir)))
      expect(error.code).toBe('SEED_SOURCE_UNAVAILABLE')
      expect(error.message).toContain('cannot be read')
    }
    finally {
      await chmod(locked, 0o700)
      await target.database.close()
    }
  })

  it('fails for a missing dir or manifest', async () => {
    const target = await setup()
    try {
      expect((await rejection(localDir('./nope').resolve(resolveContext(target.configDir)))).code).toBe('SEED_SOURCE_UNAVAILABLE')
      await rm(join(target.seedDir, 'manifest.json'))
      expect((await rejection(localDir('./testdata').resolve(resolveContext(target.configDir)))).code).toBe('SEED_MANIFEST_INVALID')
    }
    finally {
      await target.database.close()
    }
  })

  it('checks listed assets only', async () => {
    const target = await setup()
    try {
      await writeFile(join(target.seedDir, 'refresh.sql'), 'SELECT 1;\n')
      expect((await rejection(localDir('./testdata').resolve(resolveContext(target.configDir)))).code).toBe('SEED_CHECKSUM_MISMATCH')
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      await expect(localDir('./testdata').resolve(resolveContext(target.configDir))).resolves.toBeDefined()
    }
    finally {
      await target.database.close()
    }
  })

  it('stops checksum verification when the resolve is aborted', async () => {
    const target = await setup()
    try {
      await writeFile(join(target.seedDir, 'refresh.sql'), 'SELECT 1;\n')
      const controller = new AbortController()
      const reason = new Error('cancelled')
      controller.abort(reason)
      await expect(localDir('./testdata').resolve({
        ...resolveContext(target.configDir),
        signal: controller.signal,
      })).rejects.toBe(reason)
    }
    finally {
      await target.database.close()
    }
  })

  it('applies steps with params, verifies, refreshes from the home copy and reports staleness', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      const definition = localDir('./testdata')
      const { resolved, result, instance } = await stage(target, definition, { 'demo.target_date': '2026-06-03' })
      try {
        expect(result.verify).toEqual({ total: 2, failed: [] })
        expect(await rows(instance, 'SELECT value FROM demo.meta')).toEqual([
          { value: '2026-06-01' },
        ])

        const files = await copySeedFiles(target.homeDir, resolved.dir, resolved.manifest?.files ?? {})
        await rm(target.seedDir, { recursive: true })
        const home: SeedHome = {
          filesDir: seedFilesDir(target.homeDir),
          state: {
            schemaVersion: 1,
            sourceId: definition.sourceId,
            label: definition.label,
            version: resolved.version,
            manifestSha256: resolved.manifestSha256,
            params: {},
            configParams: {},
            overrides: {},
            paramsHash: '',
            buildKey: null,
            seededAt: new Date().toISOString(),
            refreshedAt: null,
            files,
            stale: { query: resolved.manifest?.staleQuery ?? null },
          },
        }
        const db = liveDb(instance)
        const context = (params: Record<string, unknown>) => ({
          dir: resolved.dir,
          home,
          params,
          db,
          signal: new AbortController().signal,
          progress: () => {},
          logger: silentLogger,
        })

        expect(await definition.isStale?.(context({ 'demo.target_date': '2026-06-03' }))).toBe(false)
        expect(await definition.isStale?.(context({ 'demo.target_date': '2026-06-10' }))).toBe(true)
        await definition.refresh?.(context({ 'demo.target_date': '2026-06-10' }))
        expect(await rows(instance, 'SELECT value FROM demo.meta')).toEqual([
          { value: '2026-06-08' },
        ])
        expect(await definition.isStale?.(context({ 'demo.target_date': '2026-06-10' }))).toBe(false)
        expect(await definition.verify?.(context({}))).toEqual([
          { id: 'anchor-monday', title: 'anchor date is a Monday', ok: true },
          { id: 'items', title: 'three items exist', ok: true },
        ])
        expect(await definition.isStale?.({
          ...context({}),
          home: {
            ...home,
            state: {
              ...home.state,
              stale: { query: null },
            },
          },
        })).toBeNull()
      }
      finally {
        await instance.pglite.close()
      }
    }
    finally {
      await target.database.close()
    }
  })

  it('rejects a verify file with more than one statement', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      await writeFile(join(target.seedDir, 'verify.sql'), `SELECT 'a' AS id, 'a' AS title, true AS ok; SELECT 1;`)
      const error = await rejection(stage(target, localDir('./testdata')))
      expect(error.code).toBe('SEED_MANIFEST_INVALID')
      expect(error.message).toContain('exactly one statement')
    }
    finally {
      await target.database.close()
    }
  })

  it('stops reading a verify file at its second statement', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      // A COPY after the second statement is never reached.
      await writeFile(join(target.seedDir, 'verify.sql'), `SELECT 'a' AS id, 'a' AS title, true AS ok;\nSELECT 1;\nCOPY t FROM stdin;\n1\n\\.\n`)
      const error = await rejection(stage(target, localDir('./testdata')))
      expect(error.code).toBe('SEED_MANIFEST_INVALID')
      expect(error.message).toContain('exactly one statement')
    }
    finally {
      await target.database.close()
    }
  })

  it('rejects verify rows of the wrong shape', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      await writeFile(join(target.seedDir, 'verify.sql'), `SELECT 'a' AS id, 'yes' AS ok`)
      expect((await rejection(stage(target, localDir('./testdata')))).code).toBe('SEED_MANIFEST_INVALID')
    }
    finally {
      await target.database.close()
    }
  })

  it('runs verify read-only', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      await writeFile(join(target.seedDir, 'verify.sql'), `INSERT INTO demo.meta VALUES ('x', 'y') RETURNING 'a' AS id, 'a' AS title, true AS ok`)
      const error = await rejection(stage(target, localDir('./testdata')))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({ phase: 'verify' })
      expect(error.message).toContain('read-only')
    }
    finally {
      await target.database.close()
    }
  })

  it('reports failing verify rows', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await setup()
    try {
      await editManifest(target, (manifest) => {
        delete manifest.assets
      })
      await writeFile(join(target.seedDir, 'verify.sql'), `SELECT 1 AS id, 'never' AS title, false AS ok`)
      const error = await rejection(stage(target, localDir('./testdata')))
      expect(error.code).toBe('SEED_VERIFY_FAILED')
      expect(error.details).toEqual({
        total: 1,
        failed: [
          { id: '1', title: 'never', ok: false },
        ],
      })
    }
    finally {
      await target.database.close()
    }
  })
})
