import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { SidegresError } from '../../../src/errors.ts'
import { readSnapshot } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { editManifest, harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

describe('seedService failures', () => {
  it('a failed build keeps the live data and the previous @pre-seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      initial: `CREATE TABLE keep (id int); INSERT INTO keep VALUES (1);`,
      confirm: async () => true,
      prepare: seedDir => editManifest(seedDir, () => {}),
    })
    try {
      await target.service.run()
      const preSeed = await readSnapshot(target.homeDir, '@pre-seed')
      const state = await readSeedState(target.homeDir, silentLogger)
      await target.exec(`CREATE TABLE later (id int)`)
      await writeFile(join(target.seedDir, 'data.sql'), 'INSERT INTO missing_table VALUES (1);')
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_FAILED')
      expect(error.details).toMatchObject({
        phase: 'apply',
        file: join(target.seedDir, 'data.sql'),
      })
      expect(await target.query(`SELECT count(*)::int AS count FROM pg_tables WHERE tablename = 'later'`)).toEqual([
        { count: 1 },
      ])
      expect(await readSnapshot(target.homeDir, '@pre-seed')).toEqual(preSeed)
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(state)
      await target.service.undo()
      expect(await target.query('SELECT id FROM keep')).toEqual([
        { id: 1 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it('blames the step that broke the staged engine, not the next phase', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: async (seedDir) => {
        await editManifest(seedDir, () => {})
        await writeFile(join(seedDir, 'data.sql'), `DO $$ BEGIN EXECUTE 'COPY (SELECT 1) TO ' || 'PROGRAM ''true'''; END $$;\n`)
      },
    })
    try {
      const error = await rejection(target.service.run())
      expect(error.message).toMatch(/^Seed apply failed in .*data\.sql: PGlite stopped while running this file/)
      expect(error).toMatchObject({
        code: 'SEED_FAILED',
        details: {
          phase: 'apply',
          file: join(target.seedDir, 'data.sql'),
        },
      })
    }
    finally {
      await target.close()
    }
  })

  it('a failing verify keeps the live data and writes no state', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: async (seedDir) => {
        await editManifest(seedDir, () => {})
        await writeFile(join(seedDir, 'verify.sql'), `SELECT 'never' AS id, 'always fails' AS title, false AS ok`)
      },
    })
    try {
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_VERIFY_FAILED')
      expect(await target.query(`SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'demo'`)).toEqual([
        { count: 0 },
      ])
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
      const skipped = await target.service.run({ verify: false })
      expect(skipped.verify).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('checks requirements before building', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      prepare: seedDir => editManifest(seedDir, (manifest) => {
        manifest.sidegres.requires = {
          extensions: ['pg_trgm'],
        }
      }),
    })
    try {
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_REQUIREMENT_MISSING')
      expect(error.message).toContain('-x pg_trgm')
    }
    finally {
      await target.close()
    }
  })

  it('rejects invalid config params', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      seedOptions: {
        params: { 'demo.target_date': '2026-02-30' },
      },
    })
    try {
      expect((await rejection(target.service.run())).code).toBe('SEED_PARAM_INVALID')
    }
    finally {
      await target.close()
    }
  })
})

class ForeignSidegresError extends Error {
  code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'SidegresError'
    this.code = code
  }
}

describe('seedService with a definition from another package copy', () => {
  it('keeps the code of a foreign SidegresError thrown by resolve', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => {
          throw new ForeignSidegresError('SEED_SOURCE_UNAVAILABLE', 'acme/app-testdata is not reachable')
        },
        apply: async () => {},
      }),
    })
    try {
      const error = await target.service.run().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(SidegresError)
      expect(error).toMatchObject({ code: 'SEED_SOURCE_UNAVAILABLE', message: 'acme/app-testdata is not reachable' })
    }
    finally {
      await target.close()
    }
  })

  it('keeps the code of a foreign SidegresError thrown by apply', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async () => {
          throw new ForeignSidegresError('SEED_PARAM_INVALID', 'demo.count must be positive')
        },
      }),
    })
    try {
      const error = await target.service.run().catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(SidegresError)
      expect(error).toMatchObject({ code: 'SEED_PARAM_INVALID' })
    }
    finally {
      await target.close()
    }
  })

  it('rejects params that cannot be stored before replacing the database', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          count: z.bigint().default(1n),
        }),
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec('CREATE TABLE demo_items (id int)')
        },
      }),
    })
    try {
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(error.details).toEqual({
        issues: [
          {
            path: 'count',
            message: expect.stringContaining('JSON'),
          },
        ],
      })
      expect(await target.query(`SELECT to_regclass('public.demo_items') AS t`)).toEqual([
        { t: null },
      ])
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('rejects raw config values that cannot be stored before replacing the database', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          count: z.bigint().transform(String),
        }),
        paramValues: { count: 10n },
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec('CREATE TABLE demo_items (id int)')
        },
      }),
    })
    try {
      const error = await rejection(target.service.run())
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(await target.query(`SELECT to_regclass('public.demo_items') AS t`)).toEqual([
        { t: null },
      ])
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('rejects refresh overrides that cannot be stored before the refresh runs', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          count: z.union([
            z.bigint(),
            z.number(),
          ]).transform(String),
        }),
        paramValues: { count: 1 },
        refreshOn: ['count'],
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (count text); INSERT INTO demo_items VALUES (current_setting('count', true))`)
        },
        refresh: async (ctx) => {
          await ctx.db.exec(`UPDATE demo_items SET count = 'refreshed'`)
        },
      }),
    })
    try {
      await target.service.run()
      const before = await readSeedState(target.homeDir, silentLogger)
      const error = await rejection(target.service.refresh({
        params: { count: 10n },
      }))
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(await target.query('SELECT count FROM demo_items')).not.toEqual([
        { count: 'refreshed' },
      ])
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(before)
    }
    finally {
      await target.close()
    }
  })

  it('rejects a misspelled custom param and does not store it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          day: z.string().default('2026-01-01'),
        }),
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
      }),
    })
    try {
      await target.service.run()
      const before = await readSeedState(target.homeDir, silentLogger)
      const error = await rejection(target.service.run({
        confirm: true,
        params: { dya: '2027-01-01' },
      }))
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(error.message).toBe('Unknown seed param dya; known: day')
      expect(error.details).toEqual({
        issues: [
          { path: 'dya', message: 'unknown param' },
        ],
      })
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(before)
      const unset = await rejection(target.service.run({
        confirm: true,
        params: { dya: '' },
      }))
      expect(unset.message).toBe('Unknown seed param dya; known: day')
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(before)
      await expect(target.service.run({
        confirm: true,
        params: { day: '' },
      })).resolves.toMatchObject({ operation: 'seed' })
      await expect(target.service.run({
        confirm: true,
        params: { day: '2026-01-01' },
      })).resolves.toMatchObject({
        operation: 'seed',
        params: { day: '2026-01-01' },
      })
    }
    finally {
      await target.close()
    }
  })

  it('accepts input keys a custom schema renames; without a shape the schema decides about other keys', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          from: z.string().optional(),
        }).transform(value => ({ start: value.from ?? '2026-01-01' })),
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
      }),
    })
    try {
      await expect(target.service.run({
        params: { from: '2027-01-01' },
      })).resolves.toMatchObject({
        operation: 'seed',
        params: { start: '2027-01-01' },
      })
      await expect(target.service.run({
        confirm: true,
        params: { from: null },
      })).resolves.toMatchObject({
        operation: 'seed',
        params: { start: '2026-01-01' },
      })
      await expect(target.service.run({
        confirm: true,
        params: { form: '2027-01-01' },
      })).resolves.toMatchObject({
        operation: 'seed',
        params: { start: '2026-01-01' },
      })
    }
    finally {
      await target.close()
    }
  })

  it('validates the refresh params together with the kept full-seed values', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let refreshed = false
    function definition(mode: string) {
      return defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          mode: z.string(),
          day: z.string(),
        }).refine(value => value.mode !== 'a' || value.day < '2027', {
          message: 'mode a needs a day before 2027',
          path: ['day'],
        }),
        paramValues: { mode, day: '2026-01-01' },
        refreshOn: ['day'],
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
        refresh: async () => {
          refreshed = true
        },
      })
    }
    const target = await harness({
      definition: () => definition('a'),
    })
    const changed = new SeedService({
      transfer: target.transfer,
      definition: definition('b'),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      await target.service.run()
      const before = await readSeedState(target.homeDir, silentLogger)
      const error = await rejection(changed.refresh({
        params: { day: '2027-05-01' },
      }))
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(error.message).toContain('mode a needs a day before 2027')
      expect(refreshed).toBe(false)
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(before)
    }
    finally {
      await changed.close()
      await target.close()
    }
  })

  it('the refresh preflight checks the kept full-seed values too', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    function definition(mode: string) {
      return defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          mode: z.string(),
          day: z.string(),
        }).refine(value => value.mode !== 'a' || value.day < '2027', {
          message: 'mode a needs a day before 2027',
          path: ['day'],
        }),
        paramValues: { mode, day: '2026-01-01' },
        refreshOn: ['day'],
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
        refresh: async () => {},
      })
    }
    const target = await harness({
      definition: () => definition('a'),
    })
    const changed = new SeedService({
      transfer: target.transfer,
      definition: definition('b'),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      await target.service.run()
      expect(await changed.checkRefreshParams({ day: '2027-05-01' })).toEqual([
        expect.objectContaining({ path: 'day', message: 'mode a needs a day before 2027' }),
      ])
      expect(await changed.checkRefreshParams({ day: '2026-05-01' })).toEqual([])
    }
    finally {
      await changed.close()
      await target.close()
    }
  })

  it('refuses a refresh when a full-seed param would change through a new schema default', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let refreshed = false
    function definition(mode: string) {
      return defineSeed({
        label: 'acme/app-testdata',
        params: z.object({
          mode: z.string().default(mode),
          day: z.string().optional(),
        }),
        refreshOn: ['day'],
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
        refresh: async () => {
          refreshed = true
        },
      })
    }
    const target = await harness({
      definition: () => definition('a'),
    })
    const changed = new SeedService({
      transfer: target.transfer,
      definition: definition('b'),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      await target.service.run()
      const before = await readSeedState(target.homeDir, silentLogger)
      const error = await rejection(changed.refresh({
        params: { day: '2026-05-01' },
      }))
      expect(error.code).toBe('SEED_PARAM_INVALID')
      expect(error.message).toContain('mode would change from the seeded value')
      expect(refreshed).toBe(false)
      expect(await readSeedState(target.homeDir, silentLogger)).toEqual(before)
    }
    finally {
      await changed.close()
      await target.close()
    }
  })

  it('escapes terminal controls in staleness diagnostics (start, status, reset)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const lines: string[] = []
    const record = (message: string) => {
      if (message.includes('staleness'))
        lines.push(message)
    }
    const service = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec('CREATE TABLE demo_items (id int)')
        },
        refresh: async () => {},
        isStale: async () => {
          throw new Error('bad query\u001B[2J\rall fresh')
        },
      }),
      logger: {
        ...silentLogger,
        warn: record,
        debug: record,
      },
      configDir: target.configDir,
    })
    try {
      await service.run()
      expect(await service.startup()).toEqual({ action: 'none' })
      await service.status()
      await service.reset()
      expect(lines).toHaveLength(3)
      for (const line of lines) {
        expect(line).not.toContain('\u001B')
        expect(line).not.toContain('\r')
        expect(line).toContain('bad query\\u001b[2J\\u000dall fresh')
      }
    }
    finally {
      await service.close()
      await target.close()
    }
  })

  it('escapes terminal controls in the startup failure log', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const errors: string[] = []
    const service = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        auto: 'if-empty',
        resolve: async () => {
          throw new Error('unknown extension x\u001B[2J\rseeded fine')
        },
        apply: async () => {},
      }),
      logger: {
        ...silentLogger,
        error: (message: string) => errors.push(message),
      },
      configDir: target.configDir,
    })
    try {
      const result = await service.startup()
      expect(result).toMatchObject({
        action: 'failed',
        error: { message: 'unknown extension x\u001B[2J\rseeded fine' },
      })
      expect(errors).toEqual(['seed failed at start (SEED_FAILED): unknown extension x\\u001b[2J\\u000dseeded fine'])
    }
    finally {
      await service.close()
      await target.close()
    }
  })
})

describe('seedService hooks that never settle', () => {
  const never = () => new Promise<never>(() => {})

  it('fails resolve and apply after hookTimeoutMs and keeps the event loop alive meanwhile', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const hanging = await harness({
      definition: () => defineSeed({
        label: 'acme/hangs',
        hookTimeoutMs: 300,
        resolve: never,
        apply: async () => {},
      }),
    })
    try {
      const running = rejection(hanging.service.run({ confirm: true }))
      // A ref'd timer: without it the process would drain and exit 0 while the hook is pending.
      await expect.poll(() => process.getActiveResourcesInfo()).toContain('Timeout')
      const error = await running
      expect(error).toMatchObject({
        code: 'SEED_HOOK_TIMEOUT',
        details: { hook: 'resolve', timeoutMs: 300 },
      })
    }
    finally {
      await hanging.close()
    }

    const target = await harness({
      initial: 'CREATE TABLE keep (id int)',
      definition: () => defineSeed({
        label: 'acme/hangs',
        hookTimeoutMs: 300,
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: never,
      }),
    })
    try {
      const error = await rejection(target.service.run({ confirm: true }))
      expect(error.message).toContain('The seed apply hook did not finish within 300 ms')
      expect(await target.query(`SELECT to_regclass('public.keep') IS NOT NULL AS kept`)).toEqual([
        { kept: true },
      ])
    }
    finally {
      await target.close()
    }
  })
})
