import type { SeedState } from '../../../src/seed/define.ts'
import type { Harness } from './helpers.ts'
import { join } from 'pathe'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { silentLogger } from '../../../src/logger.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService, STALE_RECHECK_MS } from '../../../src/seed/SeedService.ts'
import { writeSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, seedDirs } from './helpers.ts'

const reads = vi.hoisted(() => {
  const hooks: { afterRead?: (homeDir: string, state: SeedState | null) => Promise<void> } = {}
  return hooks
})

vi.mock('../../../src/seed/state.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/seed/state.ts')>()
  return {
    ...original,
    readSeedState: async (...args: Parameters<typeof original.readSeedState>) => {
      const state = await original.readSeedState(...args)
      const hook = reads.afterRead
      reads.afterRead = undefined
      await hook?.(args[0], state)
      return state
    },
  }
})

afterAll(() => seedDirs.cleanup())

const paramsSchema = z.object({
  'demo.day': z.string().optional(),
})

interface Flags {
  stale: boolean
  /** isStale waits for its abort signal. */
  block?: boolean
  /** A blocked isStale answers this once aborted instead of throwing. */
  afterAbort?: boolean
  entered?: () => void
  /** isStale throws. */
  fail?: boolean
  calls?: number
}

function custom(flags: Flags) {
  return defineSeed({
    label: 'acme/app-testdata',
    params: paramsSchema,
    paramValues: { 'demo.day': '2026-06-01' },
    refreshOn: ['demo.day'],
    resolve: async () => ({ dir: '.', version: 'v1' }),
    apply: async (ctx) => {
      await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
    },
    refresh: async (ctx) => {
      await ctx.db.exec(`UPDATE demo_items SET day = current_setting('demo.day')`, {
        settings: { 'demo.day': ctx.params['demo.day'] ?? 'unset' },
      })
    },
    isStale: async (ctx) => {
      flags.calls = (flags.calls ?? 0) + 1
      if (flags.fail === true)
        throw new Error('stale query failed')
      if (flags.block === true) {
        flags.entered?.()
        await new Promise((resolve) => {
          ctx.signal.addEventListener('abort', resolve, { once: true })
        })
        if (flags.afterAbort !== undefined)
          return flags.afterAbort
        ctx.signal.throwIfAborted()
      }
      return flags.stale
    },
    verify: async () => [],
    verifyOnSeed: false,
  })
}

function service(target: Harness, flags: Flags, clock: { now: number }, debug: string[] = []) {
  return new SeedService({
    transfer: target.transfer,
    definition: custom(flags),
    logger: {
      ...silentLogger,
      debug: (message: string) => debug.push(message),
    },
    configDir: target.configDir,
    clock: () => new Date(clock.now),
  })
}

describe('seedService staleness on a running server', () => {
  it('checks a cached answer again once it is older than STALE_RECHECK_MS', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      expect((await seed.status()).stale).toBe(false)
      // The week rolls over while the server keeps running.
      flags.stale = true
      expect((await seed.status()).stale).toBe(false)
      expect((await seed.summary()).stale).toBe(false)
      clock.now += STALE_RECHECK_MS
      expect((await seed.status()).stale).toBe(true)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('status does not cache an answer for a state that changed before the lock', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags: Flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      expect((await seed.status()).stale).toBe(false)
      flags.stale = true
      clock.now += STALE_RECHECK_MS
      const calls = flags.calls ?? 0
      reads.afterRead = async (homeDir, state) => {
        if (state !== null) {
          await writeSeedState(homeDir, {
            ...state,
            seededAt: new Date(clock.now).toISOString(),
          })
        }
      }
      await seed.status()
      expect(flags.calls ?? 0).toBe(calls)
      expect((await seed.status()).stale).toBe(true)
      expect(flags.calls ?? 0).toBe(calls + 1)
    }
    finally {
      reads.afterRead = undefined
      await seed.close()
      await target.close()
    }
  })

  it('the polled summary re-checks in the background and never blocks', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      expect((await seed.summary()).stale).toBe(false)
      flags.stale = true
      clock.now += STALE_RECHECK_MS
      // The first poll answers from the cache and starts the check; a later poll sees the result.
      expect((await seed.summary()).stale).toBe(false)
      await vi.waitFor(async () => {
        expect((await seed.summary()).stale).toBe(true)
      })
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('a passive summary never starts the check, which waits for the database lock', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    const background = vi.spyOn(target.transfer, 'runBackground')
    try {
      await seed.run()
      background.mockClear()
      flags.stale = true
      clock.now += STALE_RECHECK_MS
      expect((await seed.summary({ recheckStale: false })).stale).toBe(false)
      expect(background).not.toHaveBeenCalled()
      await seed.summary()
      expect(background).toHaveBeenCalledTimes(1)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService failed staleness checks', () => {
  it('keeps the old answer and retries only after STALE_RECHECK_MS', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags: Flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const debug: string[] = []
    const seed = service(target, flags, clock, debug)
    try {
      await seed.run()
      flags.fail = true
      flags.calls = 0
      clock.now += STALE_RECHECK_MS
      expect((await seed.status()).stale).toBe(false)
      expect((await seed.status()).stale).toBe(false)
      expect(flags.calls).toBe(1)

      clock.now += STALE_RECHECK_MS
      expect((await seed.summary()).stale).toBe(false)
      await vi.waitFor(() => expect(debug.filter(line => line.includes('staleness check skipped'))).toHaveLength(2))
      expect(flags.calls).toBe(2)
      expect((await seed.summary()).stale).toBe(false)
      expect((await seed.status()).stale).toBe(false)
      expect(flags.calls).toBe(2)

      flags.fail = false
      flags.stale = true
      clock.now += STALE_RECHECK_MS
      expect((await seed.status()).stale).toBe(true)
      expect(flags.calls).toBe(3)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService background staleness re-check', () => {
  function entering(flags: Flags) {
    return new Promise<void>((resolve) => {
      flags.entered = resolve
    })
  }

  it('gives way to foreground seed and transfer operations instead of making them BUSY', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags: Flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      clock.now += STALE_RECHECK_MS
      flags.block = true
      let entered = entering(flags)
      expect((await seed.summary()).running).toBeNull()
      await entered
      flags.block = false
      await seed.refresh()

      clock.now += STALE_RECHECK_MS
      flags.block = true
      entered = entering(flags)
      await seed.summary()
      await entered
      flags.block = false
      expect((await target.transfer.export({
        file: join(target.root, 'dump.sql'),
      })).file).toBe(join(target.root, 'dump.sql'))
    }
    finally {
      await seed.close()
      await target.close()
    }
  })

  it('drops the answer of a re-check a foreground operation aborted', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const flags: Flags = { stale: false }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      clock.now += STALE_RECHECK_MS
      flags.block = true
      flags.afterAbort = true
      const entered = entering(flags)
      await seed.summary()
      await entered
      expect(await seed.verify()).toEqual({ total: 0, failed: [] })
      // The next re-check blocks until shutdown: the summary shows what is cached.
      expect((await seed.summary()).stale).toBe(false)
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService shutdown during a staleness check', () => {
  it('close() does not wait for a running re-check; the transfer abort ends it', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    let entered = () => {}
    const hookEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    const flags: Flags = { stale: false, entered }
    const clock = {
      now: Date.UTC(2026, 5, 7, 23, 59, 0),
    }
    const seed = service(target, flags, clock)
    try {
      await seed.run()
      flags.block = true
      clock.now += STALE_RECHECK_MS
      await seed.summary()
      await hookEntered
      // Shutdown order of createServer: the seed service first, then the transfer service.
      const closed = await Promise.race([
        seed.close().then(() => 'closed'),
        new Promise(resolve => setTimeout(resolve, 5000, 'hung')),
      ])
      expect(closed).toBe('closed')
      await target.transfer.close()
      expect(target.transfer.busy).toBe(false)
    }
    finally {
      await target.close()
      await seed.close()
    }
  })
})

describe('seedService custom seed params', () => {
  it('a null value unsets the param for a custom seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const seed = service(target, { stale: false }, {
      now: Date.UTC(2026, 5, 3, 10, 0, 0),
    })
    try {
      await seed.run()
      const result = await seed.refresh({
        params: { 'demo.day': null },
      })
      expect(await target.query('SELECT day FROM demo_items')).toEqual([
        { day: 'unset' },
      ])
      expect(result.params['demo.day'] ?? null).toBeNull()
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})

describe('seedService hook params', () => {
  it('gives each hook its own copy: a hook changing params changes neither later hooks nor the seed state', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const seen: unknown[] = []
    const definition = defineSeed({
      label: 'acme/app-testdata',
      params: paramsSchema,
      paramValues: { 'demo.day': '2026-06-01' },
      refreshOn: ['demo.day'],
      resolve: async () => ({ dir: '.', version: 'v1' }),
      apply: async (ctx) => {
        seen.push(ctx.params['demo.day'])
        Object.assign(ctx.params, { 'demo.day': 'changed by apply' })
        await ctx.db.exec('CREATE TABLE demo_items (day text)')
      },
      verify: async (ctx) => {
        seen.push(ctx.params['demo.day'])
        return []
      },
    })
    const seed = new SeedService({
      transfer: target.transfer,
      definition,
      logger: silentLogger,
      configDir: target.configDir,
    })
    try {
      await seed.run()
      expect(seen).toEqual(['2026-06-01', '2026-06-01'])
      expect((await seed.status()).seeded?.params).toEqual({ 'demo.day': '2026-06-01' })
    }
    finally {
      await seed.close()
      await target.close()
    }
  })
})
