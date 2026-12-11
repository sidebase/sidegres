import type { ResolveContext } from '../../../src/seed/define.ts'
import { rm, writeFile } from 'node:fs/promises'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { seedDir, seedStateFile } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { editManifest, harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seedService.reset / undo', () => {
  it('restores @seed and refreshes when stale', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      await target.service.refresh({
        params: { 'demo.target_date': '2026-06-10' },
      })
      await target.exec(`DELETE FROM demo.item; INSERT INTO demo.item VALUES (99, '2030-01-01')`)
      const result = await target.service.reset()
      expect(result).toMatchObject({ operation: 'seed.reset', tableCount: 2, rowCount: 4 })
      expect(await target.query('SELECT id FROM demo.item ORDER BY id')).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ])
      expect(await target.anchor()).toBe('2026-06-08')
      expect((await target.service.status()).stale).toBe(false)
    }
    finally {
      await target.close()
    }
  })

  it('keeps changed non-refresh config params on refresh and keeps the seed hint', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      seedOptions: {
        params: { 'demo.target_date': '2026-06-03', 'demo.label': 'first' },
      },
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        manifest.sidegres.params = {
          'demo.target_date': { type: 'date', refresh: true },
          'demo.label': { type: 'string' },
        }
      }),
    })
    try {
      await target.service.run()
      const logs: string[] = []
      const changed = new SeedService({
        transfer: target.transfer,
        definition: localDir('./testdata', {
          params: { 'demo.target_date': '2026-06-10', 'demo.label': 'second' },
        }),
        logger: {
          ...silentLogger,
          info: (message: string) => logs.push(message),
        },
        configDir: target.configDir,
      })
      expect((await changed.status()).paramsChanged).toEqual({
        refresh: ['demo.target_date'],
        full: ['demo.label'],
      })
      await changed.refresh()
      expect(await target.anchor()).toBe('2026-06-08')
      const state = await readSeedState(target.homeDir, silentLogger)
      expect(state?.params).toEqual({ 'demo.target_date': '2026-06-10', 'demo.label': 'first' })
      expect(state?.configParams).toEqual({ 'demo.target_date': '2026-06-10', 'demo.label': 'first' })
      expect(logs.some(line => line.includes('demo.label') && line.includes('run sidegres seed'))).toBe(true)
      expect((await changed.status()).paramsChanged).toEqual({
        refresh: [],
        full: ['demo.label'],
      })

      await changed.reset()
      expect((await readSeedState(target.homeDir, silentLogger))?.params).toEqual({ 'demo.target_date': '2026-06-10', 'demo.label': 'first' })
    }
    finally {
      await target.close()
    }
  })

  it('reports a restored @seed when the refresh after the reset fails', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let failRefresh = false
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        isStale: async () => failRefresh,
        refresh: async () => {
          throw new Error('refresh broke')
        },
      }),
    })
    try {
      await target.service.run()
      await target.exec(`UPDATE demo_items SET day = 'changed'`)
      failRefresh = true
      const error = await rejection(target.service.reset())
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toEqual({ phase: 'reset-refresh', restored: true })
      expect(error.message).toBe('@seed was restored; the follow-up refresh failed (data is @seed without refresh): refresh broke')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
      expect((await target.service.status()).stale).toBe(true)
    }
    finally {
      await target.close()
    }
  })

  it('reports an applied refresh when its result cannot be read after the commit', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      Reflect.set(target.service, 'liveCounts', async () => {
        throw new Error('count failed')
      })
      const error = await rejection(target.service.refresh({
        params: { 'demo.target_date': '2026-06-10' },
      }))
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toEqual({ phase: 'refresh-result', applied: true })
      expect(error.message).toBe('The refresh was applied, but its result could not be read: count failed')
    }
    finally {
      await target.close()
    }
  })

  it('reports an applied refresh when the seed state cannot be saved after it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let breakState = false
    let stale = false
    let homeDir = ''
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        isStale: async () => stale,
        refresh: async (ctx) => {
          await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
          if (breakState) {
            // A file where the seed state directory belongs: the state write after the commit fails.
            await rm(seedDir(homeDir), { recursive: true, force: true })
            await writeFile(seedDir(homeDir), 'not a directory')
          }
        },
      }),
    })
    homeDir = target.homeDir
    try {
      await target.service.run()
      breakState = true
      const error = await rejection(target.service.refresh())
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toEqual({ phase: 'refresh-state', applied: true })
      expect(error.message).toMatch(/^The refresh was applied, but the seed state could not be saved: /)
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'refreshed' },
      ])

      await rm(seedDir(homeDir), { force: true })
      breakState = false
      await target.service.run({ confirm: true })
      await target.exec(`UPDATE demo_items SET day = 'changed'`)
      breakState = true
      stale = true
      const resetError = await rejection(target.service.reset())
      expect(resetError.code).toBe('SEED_FAILED')
      expect(resetError.details).toEqual({ phase: 'refresh-state', restored: true, applied: true })
      expect(resetError.message).toMatch(/^@seed was restored and the follow-up refresh was applied, but the seed state could not be saved: /)
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'refreshed' },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('a cancel after @seed was restored finishes the staleness check and the refresh', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const controller = new AbortController()
    let stale = false
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        isStale: async (ctx) => {
          if (!stale)
            return false
          controller.abort()
          ctx.signal.throwIfAborted()
          return true
        },
        refresh: async (ctx) => {
          ctx.signal.throwIfAborted()
          await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
        },
      }),
    })
    try {
      await target.service.run()
      await target.exec(`UPDATE demo_items SET day = 'changed'`)
      stale = true
      const result = await target.service.reset({ signal: controller.signal })
      expect(result.operation).toBe('seed.reset')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'refreshed' },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('shutdown stops a hanging refresh after @seed was restored and reports the restore', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const entered = Promise.withResolvers<void>()
    let stale = false
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        isStale: async () => stale,
        refresh: async (ctx) => {
          entered.resolve()
          await new Promise((resolve) => {
            ctx.signal.addEventListener('abort', resolve, { once: true })
          })
          ctx.signal.throwIfAborted()
        },
      }),
    })
    try {
      await target.service.run()
      await target.exec(`UPDATE demo_items SET day = 'changed'`)
      stale = true
      const resetting = rejection(target.service.reset())
      await entered.promise
      await target.transfer.close()
      const error = await resetting
      expect(error.code).toBe('ABORTED')
      expect(error.details).toMatchObject({ phase: 'reset-refresh', restored: true })
    }
    finally {
      await target.close()
    }
  })

  it('restores @seed without refresh when not stale', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      const before = (await readSeedState(target.homeDir, silentLogger))?.refreshedAt
      await target.exec(`DELETE FROM demo.item`)
      await target.service.reset()
      expect(await target.query('SELECT count(*)::int AS count FROM demo.item')).toEqual([
        { count: 3 },
      ])
      expect((await readSeedState(target.homeDir, silentLogger))?.refreshedAt).toBe(before)
    }
    finally {
      await target.close()
    }
  })

  it('fails with SEED_NOT_SEEDED before a seed and SNAPSHOT_NOT_FOUND without @pre-seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      expect((await rejection(target.service.reset())).code).toBe('SEED_NOT_SEEDED')
      await target.service.run()
      expect((await rejection(target.service.undo())).code).toBe('SNAPSHOT_NOT_FOUND')
      expect(await readSeedState(target.homeDir, silentLogger)).not.toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('seeding an empty database drops an older @pre-seed, so undo cannot restore unrelated data', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    try {
      await target.service.run()
      await target.service.run({ confirm: true })
      expect((await target.service.summary()).canUndo).toBe(true)
      await target.exec('DROP SCHEMA demo CASCADE')
      const result = await target.service.run()
      expect(result.preSeedSnapshot).toBe(false)
      expect((await target.service.summary()).canUndo).toBe(false)
      expect((await rejection(target.service.undo())).code).toBe('SNAPSHOT_NOT_FOUND')
    }
    finally {
      await target.close()
    }
  })

  it('a stale reset without a refresh step restores @seed and reports stale instead of failing', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        delete manifest.sidegres.refresh
      }),
    })
    try {
      await target.service.run()
      await target.exec(`DELETE FROM demo.item`)
      // Another target week in the config: @seed is stale, but there is no refresh step.
      const changed = new SeedService({
        transfer: target.transfer,
        definition: localDir('./testdata', {
          params: { 'demo.target_date': '2026-06-10' },
        }),
        logger: silentLogger,
        configDir: target.configDir,
      })
      const result = await changed.reset()
      expect(result.operation).toBe('seed.reset')
      expect(await target.query('SELECT count(*)::int AS count FROM demo.item')).toEqual([
        { count: 3 },
      ])
      expect((await changed.status()).stale).toBe(true)
    }
    finally {
      await target.close()
    }
  })

  it('reset on a memory server runs the seeded version again for a seed with versions', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const requested: (string | undefined)[] = []
    const base = defineSeed({
      label: 'acme/app-testdata',
      resolve: async (ctx: ResolveContext) => {
        requested.push(ctx.version)
        return { dir: '.', version: ctx.version ?? 'v2' }
      },
      apply: async (ctx) => {
        await ctx.db.exec(`CREATE TABLE demo_items (id int); INSERT INTO demo_items VALUES (1)`)
      },
    })
    const target = await harness({
      memory: true,
      definition: () => Object.freeze({ ...base, versioned: true }),
    })
    try {
      await target.service.run()
      const result = await target.service.reset()
      expect(result).toMatchObject({ operation: 'seed.reset', version: 'v2' })
      expect(requested).toEqual([undefined, 'v2'])
    }
    finally {
      await target.close()
    }
  })

  it('refresh and reset refuse to run the hooks of a changed source on the seeded data', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness()
    const refreshed: string[] = []
    const others = [
      localDir('./other-testdata', {
        params: { 'demo.target_date': '2026-06-10' },
      }),
      defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async () => {},
        refresh: async () => {
          refreshed.push('custom')
        },
      }),
    ]
    try {
      await target.service.run()
      for (const definition of others) {
        const other = new SeedService({
          transfer: target.transfer,
          definition,
          logger: silentLogger,
          configDir: target.configDir,
        })
        for (const operation of [
          () => other.refresh(),
          () => other.reset(),
        ]) {
          const error = await rejection(operation())
          expect(error.code).toBe('USAGE')
          expect(error.message).toContain('run sidegres seed to switch')
        }
        await other.close()
      }
      expect(refreshed).toEqual([])
      expect(await target.anchor()).toBe('2026-06-01')
    }
    finally {
      await target.close()
    }
  })

  it('reset without a refresh restores the params @seed was taken with; overrides stay; old state files keep theirs', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          'demo.day': z.string().optional(),
        }),
        paramValues: { 'demo.day': '2026-06-01' },
        refreshOn: ['demo.day'],
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        },
        refresh: async (ctx) => {
          await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
        },
        isStale: async () => false,
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      await seed.run()
      await seed.refresh({
        params: { 'demo.day': '2026-06-08' },
      })
      const result = await seed.reset()
      expect(result.params).toEqual({ 'demo.day': '2026-06-01' })
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
      const state = await readSeedState(target.homeDir, silentLogger)
      expect(state).toMatchObject({
        params: { 'demo.day': '2026-06-01' },
        overrides: { 'demo.day': '2026-06-08' },
        refreshedAt: null,
      })

      await seed.refresh()
      const { seedParams: _seedParams, ...older } = (await readSeedState(target.homeDir, silentLogger)) ?? {}
      await writeFile(seedStateFile(target.homeDir), JSON.stringify(older))
      await seed.reset()
      expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({
        params: { 'demo.day': '2026-06-08' },
        refreshedAt: expect.any(String),
      })
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})
