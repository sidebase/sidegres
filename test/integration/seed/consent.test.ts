import type { Harness } from './helpers.ts'
import process from 'node:process'
import { afterAll, describe, expect, it } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

function service(target: Harness, duringApply: () => Promise<void> = async () => {}) {
  return new SeedService({
    transfer: target.transfer,
    definition: defineSeed({
      label: 'acme/app-testdata',
      resolve: async () => ({ dir: '.', version: 'v1' }),
      apply: async (ctx) => {
        await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        await duringApply()
      },
    }),
    logger: silentLogger,
    configDir: target.configDir,
  })
}

describe('seedService consent', () => {
  it('refuses the swap when tables appeared during the build without consent', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const seed = service(target, () => target.exec(`CREATE TABLE client_work (id int); INSERT INTO client_work VALUES (1)`))
    try {
      const error = await rejection(seed.run())
      expect(error.code).toBe('SEED_DATA_PRESENT')
      expect(error.details).toMatchObject({ tableCount: 1, rowCount: 1 })
      expect(await target.query('SELECT id FROM client_work')).toEqual([
        { id: 1 },
      ])
      expect(await target.query(`SELECT to_regclass('public.demo_items') AS t`)).toEqual([
        { t: null },
      ])
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('an explicit confirm still replaces tables that appeared during the build', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const seed = service(target, () => target.exec(`CREATE TABLE client_work (id int)`))
    try {
      const result = await seed.run({ confirm: true })
      expect(result.preSeedSnapshot).toBe(true)
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('tells the prompt whether the replaced data survives (memory server: no @pre-seed)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    for (const memory of [false, true]) {
      const target = await harness({
        definition: () => null,
        memory,
        initial: 'CREATE TABLE client_work (id int)',
      })
      const seed = service(target)
      try {
        const error = await rejection(seed.run({ prompt: false }))
        expect(error.code).toBe('SEED_DATA_PRESENT')
        expect(error.details).toMatchObject({ tableCount: 1, memory })
      }
      finally {
        await seed.close()
        await target.close()
      }
    }
  })
})

describe('seedService consent before the download', () => {
  it('refuses data present without confirm before resolving the source', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
      initial: 'CREATE TABLE client_work (id int); INSERT INTO client_work VALUES (1);',
    })
    let resolved = 0
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => {
          resolved++
          throw new SidegresError('SEED_SOURCE_UNAVAILABLE', 'acme/app-testdata is not reachable')
        },
        apply: async () => {},
      }),
      logger: silentLogger,
      configDir: target.configDir,
      confirm: async () => true,
    })
    try {
      const error = await rejection(seed.run({ prompt: false }))
      expect(error.code).toBe('SEED_DATA_PRESENT')
      expect(error.details).toEqual({
        tableCount: 1,
        rowCount: 1,
        label: 'acme/app-testdata',
        memory: false,
      })
      expect(resolved).toBe(0)
      expect((await rejection(seed.run({ prompt: false, confirm: true }))).code).toBe('SEED_SOURCE_UNAVAILABLE')
      expect(resolved).toBe(1)
      // A caller that asks after the refusal gets it after resolving, with the version.
      expect((await rejection(seed.run({ prompt: false, confirmLater: true }))).code).toBe('SEED_SOURCE_UNAVAILABLE')
      expect(resolved).toBe(2)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService consent for data outside base tables', () => {
  it.each([
    ['a materialized view', 'CREATE MATERIALIZED VIEW client_view AS SELECT 1 AS x'],
    ['a view', 'CREATE VIEW client_view AS SELECT 1 AS x'],
    ['a sequence', 'CREATE SEQUENCE client_seq'],
    ['a function', 'CREATE FUNCTION client_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$'],
    ['a type', `CREATE TYPE client_mood AS ENUM ('ok')`],
  ])('asks before replacing %s and keeps it in @pre-seed', { timeout: HEAVY_TIMEOUT_MS }, async (_name, initial) => {
    const target = await harness({
      definition: () => null,
      initial,
    })
    const seed = service(target)
    try {
      const error = await rejection(seed.run({ prompt: false }))
      expect(error.code).toBe('SEED_DATA_PRESENT')
      expect(error.details).toMatchObject({ tableCount: 0, rowCount: 0 })
      const result = await seed.run({ confirm: true })
      expect(result.preSeedSnapshot).toBe(true)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('startup does not seed over a database with only a view', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
      initial: 'CREATE VIEW client_view AS SELECT 1 AS x',
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        auto: 'if-empty',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      expect((await seed.startup()).action).toBe('skipped-not-empty')
      expect(await target.query(`SELECT to_regclass('public.client_view') AS v`)).toEqual([
        { v: 'client_view' },
      ])
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('an extension and the auto-create policy objects still count as empty', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
      extensions: ['pg_trgm'],
      autoCreateExtension: true,
    })
    const seed = service(target)
    try {
      const result = await seed.run({ prompt: false })
      expect(result.preSeedSnapshot).toBe(false)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService confirm callback', () => {
  it('cleans up the abort wait when the callback throws synchronously', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: () => {
        throw new Error('confirm failed')
      },
    })
    try {
      await expect(target.service.run()).rejects.toThrow('confirm failed')
      await target.close()
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toEqual([])
    }
    finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
