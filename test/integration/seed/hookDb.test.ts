import type { SeedContext, VerifyRow } from '../../../src/seed/define.ts'
import type { Harness } from './helpers.ts'
import { writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService } from '../../../src/seed/SeedService.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

interface Hooks {
  apply?: (ctx: SeedContext<unknown>) => Promise<void>
  refresh?: (ctx: SeedContext<unknown>) => Promise<void>
  isStale?: (ctx: SeedContext<unknown>) => Promise<boolean | null>
  verify?: (ctx: SeedContext<unknown>) => Promise<VerifyRow[]>
}

function service(target: Harness, hooks: Hooks) {
  return new SeedService({
    transfer: target.transfer,
    definition: defineSeed({
      label: 'acme/app-testdata',
      resolve: async () => ({ dir: '.', version: 'v1' }),
      apply: async (ctx) => {
        await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
        await hooks.apply?.(ctx)
      },
      ...(hooks.refresh === undefined
        ? {}
        : { refresh: hooks.refresh }),
      ...(hooks.isStale === undefined
        ? {}
        : { isStale: hooks.isStale }),
      ...(hooks.verify === undefined
        ? {}
        : { verify: hooks.verify }),
      verifyOnSeed: false,
    }),
    logger: silentLogger,
    configDir: target.configDir,
  })
}

async function parallelSettings(ctx: SeedContext<unknown>): Promise<string[]> {
  const read = (value: string) => ctx.db.query<{ v: string }>(`SELECT current_setting('demo.value') AS v`, [], {
    settings: { 'demo.value': value },
  })
  const rows = await Promise.all([
    read('first'),
    read('second'),
  ])
  return rows.map(result => result[0]?.v ?? '')
}

async function withSeed(hooks: Hooks, fn: (seed: SeedService, target: Harness) => Promise<void>) {
  const target = await harness({
    definition: () => null,
  })
  const seed = service(target, hooks)
  try {
    await fn(seed, target)
  }
  finally {
    await seed.close()
    await target.close()
  }
}

describe('seedDb in hooks', () => {
  it('rolls back earlier writes of a custom refresh that fails', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await withSeed({
      refresh: async (ctx) => {
        await ctx.db.exec(`UPDATE demo_items SET day = 'refreshed'`)
        await ctx.db.exec(`INSERT INTO demo_items VALUES ('second')`, {
          settings: { 'demo.value': 'x' },
        })
        throw new Error('refresh broke halfway')
      },
    }, async (seed, target) => {
      await seed.run()
      const error = await rejection(seed.refresh())
      expect(error.code).toBe('SEED_FAILED')
      expect(error.message).toContain('The data is unchanged')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('commits a custom refresh as a whole and keeps a caught failed step from aborting it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await withSeed({
      refresh: async (ctx) => {
        await ctx.db.exec(`UPDATE demo_items SET day = current_setting('demo.value')`, {
          settings: { 'demo.value': 'refreshed' },
        })
        await ctx.db.exec('SELECT 1 / 0').catch(() => {})
        await ctx.db.exec(`INSERT INTO demo_items VALUES ('second')`)
      },
    }, async (seed, target) => {
      await seed.run()
      await seed.refresh()
      expect(await target.query('SELECT day FROM demo_items ORDER BY day')).toEqual([
        { day: 'refreshed' },
        { day: 'second' },
      ])
    })
  })

  it('runs parallel calls one at a time, each with its own settings (staged and live)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const seen: Record<string, string[]> = {}
    await withSeed({
      apply: async (ctx) => {
        seen.apply = await parallelSettings(ctx)
      },
      refresh: async (ctx) => {
        seen.refresh = await parallelSettings(ctx)
      },
      isStale: async (ctx) => {
        seen.isStale = await parallelSettings(ctx)
        return false
      },
    }, async (seed) => {
      await seed.run()
      await seed.refresh()
      expect(seen).toEqual({
        apply: ['first', 'second'],
        refresh: ['first', 'second'],
        isStale: ['first', 'second'],
      })
    })
  })

  it('refuses transaction statements in refresh SQL before running them', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const outcome: Record<string, string> = {}
    await withSeed({
      refresh: async (ctx) => {
        outcome.exec = await ctx.db.exec(`UPDATE demo_items SET day = 'committed early'; COMMIT`).then(() => 'ok', (error: unknown) => String(error))
        outcome.query = await ctx.db.query('COMMIT').then(() => 'ok', (error: unknown) => String(error))
        outcome.rollback = await ctx.db.exec(`ROLLBACK`).then(() => 'ok', (error: unknown) => String(error))
        throw new Error('refresh broke after the commit attempts')
      },
    }, async (seed, target) => {
      await seed.run()
      const error = await rejection(seed.refresh())
      expect(error.code).toBe('SEED_FAILED')
      expect(outcome.exec).toContain('transaction')
      expect(outcome.query).toContain('transaction')
      expect(outcome.rollback).toContain('transaction')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('runs parallel refresh exec and import in call order', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let moreSql = ''
    await withSeed({
      refresh: async (ctx) => {
        await Promise.all([
          ctx.db.exec('CREATE TABLE demo_more (day text)'),
          ctx.db.import(moreSql),
        ])
      },
    }, async (seed, target) => {
      moreSql = join(target.root, 'more.sql')
      await writeFile(moreSql, `INSERT INTO demo_more VALUES ('imported');`)
      await seed.run()
      await seed.refresh()
      expect(await target.query('SELECT day FROM demo_more')).toEqual([
        { day: 'imported' },
      ])
    })
  })

  it('refuses transaction statements in isStale and verify SQL before running them', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const outcome: Record<string, string> = {}
    const attempt = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: unknown) => String(error))
    await withSeed({
      isStale: async (ctx) => {
        outcome.isStale = await attempt(ctx.db.exec(`COMMIT; UPDATE demo_items SET day = 'changed by isStale'`))
        return false
      },
      verify: async (ctx) => {
        outcome.exec = await attempt(ctx.db.exec(`COMMIT; UPDATE demo_items SET day = 'changed by verify'`))
        outcome.query = await attempt(ctx.db.query('ROLLBACK'))
        return [
          { id: 'items', title: 'items exist', ok: true },
        ]
      },
    }, async (seed, target) => {
      await seed.run()
      await seed.verify()
      expect(outcome.isStale).toContain('transaction')
      expect(outcome.exec).toContain('transaction')
      expect(outcome.query).toContain('transaction')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('waits for parallel refresh calls before rolling back', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await withSeed({
      refresh: async (ctx) => {
        await Promise.all([
          ctx.db.query('SELECT 1 / 0'),
          ctx.db.exec(`UPDATE demo_items SET day = 'parallel write'`),
        ])
      },
    }, async (seed, target) => {
      await seed.run()
      const error = await rejection(seed.refresh())
      expect(error.code).toBe('SEED_FAILED')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('refuses db calls after the refresh hook settled', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let late: Promise<string> | undefined
    await withSeed({
      refresh: async (ctx) => {
        late = new Promise<void>(resolve => setImmediate(resolve)).then(() => ctx.db.exec(`UPDATE demo_items SET day = 'late write'`)).then(() => 'ok', (error: unknown) => String(error))
      },
    }, async (seed, target) => {
      await seed.run()
      await seed.refresh()
      expect(await late).toContain('refresh already finished')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('refuses built-in setting names in exec and query (staged and live)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const seen: Record<string, string[]> = {}
    async function tryBuiltIn(ctx: SeedContext<unknown>): Promise<string[]> {
      const outcome = (error: unknown) => error instanceof SidegresError
        ? `${error.code}: ${error.message}`
        : String(error)
      return Promise.all([
        ctx.db.exec('SELECT 1', {
          settings: { search_path: 'demo' },
        }).then(() => 'ok', outcome),
        ctx.db.query('SELECT 1', [], {
          settings: { search_path: 'demo' },
        }).then(() => 'ok', outcome),
      ])
    }
    await withSeed({
      apply: async (ctx) => {
        seen.apply = await tryBuiltIn(ctx)
      },
      refresh: async (ctx) => {
        seen.refresh = await tryBuiltIn(ctx)
      },
      isStale: async (ctx) => {
        seen.isStale = await tryBuiltIn(ctx)
        return false
      },
    }, async (seed) => {
      await seed.run()
      await seed.refresh()
      const refused = 'USAGE: Invalid setting name "search_path": expected a custom setting like demo.target_date'
      expect(seen).toEqual({
        apply: [refused, refused],
        refresh: [refused, refused],
        isStale: [refused, refused],
      })
    })
  })

  it('refuses readOnly calls inside refresh', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    let outcome = ''
    await withSeed({
      apply: async (ctx) => {
        await ctx.db.exec('CREATE SEQUENCE demo_seq')
      },
      refresh: async (ctx) => {
        outcome = await ctx.db.query(`SELECT nextval('demo_seq') AS n`, [], { readOnly: true }).then(() => 'ok', (error: unknown) => error instanceof SidegresError
          ? `${error.code}: ${error.message}`
          : String(error))
      },
    }, async (seed, target) => {
      await seed.run()
      await seed.refresh()
      expect(outcome).toBe('USAGE: readOnly is not available in refresh')
      expect(await target.query(`SELECT is_called FROM demo_seq`)).toEqual([
        { is_called: false },
      ])
    })
  })

  it('runs isStale read-only: writes fail', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const outcome: Record<string, string> = {}
    await withSeed({
      isStale: async (ctx) => {
        outcome.exec = await ctx.db.exec(`UPDATE demo_items SET day = 'changed by isStale'`).then(() => 'ok', (error: unknown) => String(error))
        outcome.import = await ctx.db.import('stale.sql').then(() => 'ok', (error: unknown) => String(error))
        return false
      },
    }, async (seed, target) => {
      await seed.run()
      expect(outcome.exec).toContain('read-only')
      expect(outcome.import).toContain('read-only')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('live verify is read-only: writes fail and import is refused', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const outcome: Record<string, string> = {}
    await withSeed({
      verify: async (ctx) => {
        outcome.exec = await ctx.db.exec(`UPDATE demo_items SET day = 'changed by verify'`).then(() => 'ok', (error: unknown) => String(error))
        outcome.query = await ctx.db.query(`INSERT INTO demo_items VALUES ('verify') RETURNING day`).then(() => 'ok', (error: unknown) => String(error))
        outcome.import = await ctx.db.import('verify.sql').then(() => 'ok', (error: unknown) => String(error))
        return [
          { id: 'items', title: 'items exist', ok: true },
        ]
      },
    }, async (seed, target) => {
      await seed.run()
      expect(await seed.verify()).toEqual({ total: 1, failed: [] })
      expect(outcome.exec).toContain('read-only')
      expect(outcome.query).toContain('read-only')
      expect(outcome.import).toContain('read-only')
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'seeded' },
      ])
    })
  })

  it('refuses db calls after a staged or read-only hook settled', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const late: Record<string, Promise<string>> = {}
    function failInParallel(hook: string) {
      return async (ctx: SeedContext<unknown>) => {
        await Promise.all([
          ctx.db.query('SELECT 1 / 0'),
          ctx.db.query('SELECT 1'),
        ]).finally(() => {
          late[hook] = new Promise<void>(resolve => setImmediate(resolve)).then(() => ctx.db.query('SELECT 1')).then(() => 'ok', (error: unknown) => String(error))
        })
      }
    }
    const target = await harness({
      definition: () => null,
    })
    let failApply = true
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
          if (failApply)
            await failInParallel('apply')(ctx)
        },
        isStale: async (ctx) => {
          await failInParallel('isStale')(ctx)
          return false
        },
        verify: async (ctx) => {
          await failInParallel(late.stagedVerify === undefined
            ? 'stagedVerify'
            : 'verify')(ctx)
          return []
        },
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      expect((await rejection(seed.run())).details).toMatchObject({ phase: 'apply' })
      failApply = false
      expect((await rejection(seed.run())).details).toMatchObject({ phase: 'verify' })
      await seed.run({ verify: false })
      await expect(seed.verify()).rejects.toThrow('division by zero')
      expect(Object.keys(late).sort()).toEqual([
        'apply',
        'isStale',
        'stagedVerify',
        'verify',
      ])
      for (const result of Object.values(late))
        expect(await result).toContain('already finished')
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('rejects malformed verify rows instead of trusting truthiness (staged and live)', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    // Plain JavaScript hooks can return anything.
    const malformed: VerifyRow[] = JSON.parse('[{ "id": "items", "title": "items exist", "ok": "no" }]')
    const target = await harness({
      definition: () => null,
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition: defineSeed({
        label: 'acme/app-testdata',
        resolve: async () => ({ dir: '.', version: 'v1' }),
        apply: async (ctx) => {
          await ctx.db.exec(`CREATE TABLE demo_items (day text)`)
        },
        verify: async () => malformed,
      }),
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      const staged = await rejection(seed.run())
      expect(staged.code).toBe('SEED_FAILED')
      expect(staged.details).toEqual({ phase: 'verify' })
      expect(staged.message).toContain('0.ok')
      expect(await target.query(`SELECT to_regclass('public.demo_items') AS t`)).toEqual([
        { t: null },
      ])
      await seed.run({ verify: false })
      const live = await rejection(seed.verify())
      expect(live.code).toBe('SEED_FAILED')
      expect(live.details).toEqual({ phase: 'verify' })
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})
