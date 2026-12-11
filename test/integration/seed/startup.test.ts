import type { SeedAuto, SeedDefinition } from '../../../src/seed/define.ts'
import type { SeedConfirm, SeedConfirmInfo } from '../../../src/seed/SeedService.ts'
import type { Harness } from './helpers.ts'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'pathe'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { seedStateLines } from '../../../src/cli/ui/seedMenu.ts'
import { SidegresError } from '../../../src/errors.ts'
import { seedFilesDir, seedStateFile } from '../../../src/home/index.ts'
import { silentLogger } from '../../../src/logger.ts'
import { localDir } from '../../../src/seed/adapters/localDir.ts'
import { defineSeed } from '../../../src/seed/define.ts'
import { SeedService, SKIPPED_NOT_EMPTY_MESSAGE } from '../../../src/seed/SeedService.ts'
import { readSeedState } from '../../../src/seed/state.ts'
import { harness, HEAVY_TIMEOUT_MS, rejection, seedDirs } from './helpers.ts'

afterAll(() => seedDirs.cleanup())

const paramsSchema = z.object({
  'demo.day': z.string().optional(),
  'demo.label': z.string().optional(),
})

interface Calls {
  resolve: number
  apply: number
  refresh: number
  stale: number
}

interface FakeOptions {
  id?: string
  auto?: SeedAuto
  values?: z.input<typeof paramsSchema>
  stale?: boolean | null | 'throw'
  failRefresh?: boolean
  /** Fails while `left` > 0, counting down. */
  refreshFailures?: { left: number }
  failResolve?: boolean
  /** Fails `apply` like a failed `after` command with this output. */
  afterOutput?: string
  pinnedVersion?: string
  label?: string
  /** `false`: the seed has no refresh step. */
  refresh?: false
  onResolve?: () => Promise<void>
}

function newCalls(): Calls {
  return {
    resolve: 0,
    apply: 0,
    refresh: 0,
    stale: 0,
  }
}

function fake(calls: Calls, options: FakeOptions = {}): SeedDefinition {
  const definition = defineSeed({
    label: options.label ?? 'acme/app-testdata',
    id: options.id ?? 'custom:acme/app-testdata',
    params: paramsSchema,
    paramValues: options.values ?? { 'demo.day': '2026-06-01' },
    refreshOn: ['demo.day'],
    ...(options.auto === undefined
      ? {}
      : { auto: options.auto }),
    resolve: async () => {
      calls.resolve++
      await options.onResolve?.()
      if (options.failResolve === true)
        throw new SidegresError('SEED_SOURCE_UNAVAILABLE', 'acme/app-testdata is not reachable')
      return { dir: '.', version: 'v1' }
    },
    apply: async (ctx) => {
      calls.apply++
      if (options.afterOutput !== undefined) {
        throw new SidegresError('SEED_FAILED', 'Seed after command exited with code 1: migrate', {
          details: { phase: 'after', afterOutput: options.afterOutput, exitCode: 1 },
        })
      }
      await ctx.db.exec(`CREATE TABLE demo_items (day text); INSERT INTO demo_items VALUES ('seeded')`)
    },
    refresh: async (ctx) => {
      calls.refresh++
      const failures = options.refreshFailures
      const failOnce = failures !== undefined && failures.left-- > 0
      const fail = options.failRefresh === true || failOnce
        ? '; SELECT 1 / 0'
        : ''
      await ctx.db.exec(`UPDATE demo_items SET day = current_setting('demo.day')${fail}`, {
        settings: { 'demo.day': ctx.params['demo.day'] ?? 'unset' },
      })
    },
    isStale: async () => {
      calls.stale++
      if (options.stale === 'throw')
        throw new Error('stale query failed')
      return options.stale ?? false
    },
  })
  const { refresh, ...withoutRefresh } = definition
  return Object.freeze({
    ...withoutRefresh,
    ...(options.refresh === false || refresh === undefined
      ? {}
      : { refresh }),
    ...(options.pinnedVersion === undefined
      ? {}
      : { pinnedVersion: options.pinnedVersion }),
  })
}

function service(target: Harness, definition: SeedDefinition | null, confirm?: SeedConfirm) {
  const logs: string[] = []
  const warnings: string[] = []
  const record = (message: string) => {
    logs.push(message)
  }
  const instance = new SeedService({
    transfer: target.transfer,
    definition,
    logger: {
      ...silentLogger,
      info: record,
      warn: (message: string) => {
        warnings.push(message)
        logs.push(message)
      },
      error: record,
    },
    configDir: target.configDir,
    ...(confirm === undefined
      ? {}
      : { confirm }),
  })
  return { service: instance, logs, warnings }
}

async function days(target: Harness): Promise<string[]> {
  return (await target.query<{ day: string }>('SELECT day FROM demo_items')).map(row => row.day)
}

const EXISTING = `CREATE TABLE demo_existing (id int); INSERT INTO demo_existing VALUES (1), (2)`

describe('seedService.startup without seed state', () => {
  it('does nothing without a definition', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      memory: true,
      definition: () => null,
    })
    try {
      expect(await target.service.startup()).toEqual({ action: 'none' })
    }
    finally {
      await target.close()
    }
  })

  it.each([
    {
      name: 'auto false (definition)',
      auto: false,
      option: undefined,
      action: 'none',
      apply: 0,
    },
    {
      name: 'auto false (override)',
      auto: 'refresh',
      option: false,
      action: 'none',
      apply: 0,
    },
    {
      name: 'if-empty',
      auto: 'if-empty',
      option: undefined,
      action: 'seeded',
      apply: 1,
    },
    {
      name: 'refresh',
      auto: 'refresh',
      option: undefined,
      action: 'seeded',
      apply: 1,
    },
    {
      name: 'override if-empty',
      auto: false,
      option: 'if-empty',
      action: 'seeded',
      apply: 1,
    },
  ] as const)('empty database, $name → $action', { timeout: HEAVY_TIMEOUT_MS }, async (row) => {
    const calls = newCalls()
    const target = await harness({
      memory: true,
      definition: () => fake(calls, { auto: row.auto }),
    })
    try {
      const result = await target.service.startup(row.option === undefined
        ? {}
        : { auto: row.option })
      expect(result.action).toBe(row.action)
      expect(calls.apply).toBe(row.apply)
      if (result.action === 'seeded') {
        expect(result.result).toMatchObject({
          operation: 'seed',
          version: 'v1',
          tableCount: 1,
          rowCount: 1,
        })
        expect(await days(target)).toEqual(['seeded'])
      }
    }
    finally {
      await target.close()
    }
  })

  it('data without state and the default confirm → skipped-not-empty without resolving', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const target = await harness({ memory: true, initial: EXISTING })
    try {
      const { service: startup, warnings } = service(target, fake(calls))
      expect(await startup.startup()).toEqual({ action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE })
      expect(warnings).toContain(SKIPPED_NOT_EMPTY_MESSAGE)
      expect(calls).toEqual(newCalls())
      expect(await target.query('SELECT id FROM demo_existing')).toHaveLength(2)
    }
    finally {
      await target.close()
    }
  })

  it('data without state, confirm answers no → skipped-not-empty', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const asked: SeedConfirmInfo[] = []
    const target = await harness({ memory: true, initial: EXISTING })
    try {
      const { service: startup, logs, warnings } = service(target, fake(calls), async (info) => {
        asked.push(info)
        return false
      })
      expect((await startup.startup()).action).toBe('skipped-not-empty')
      expect(logs).toContain(SKIPPED_NOT_EMPTY_MESSAGE)
      expect(warnings).toEqual([])
      expect(asked).toEqual([
        {
          tableCount: 1,
          rowCount: 2,
          label: 'acme/app-testdata',
          version: 'v1',
          memory: true,
        },
      ])
      expect(calls.apply).toBe(0)
      expect(await target.query('SELECT id FROM demo_existing')).toHaveLength(2)
      // The CLI shows the refusal itself (◇ Seed cancelled): no log line then.
      const logged = logs.length
      expect(await startup.startup({ quietRefusal: true })).toEqual({ action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE, refused: true })
      expect(logs).toHaveLength(logged)
    }
    finally {
      await target.close()
    }
  })

  it('data that appears after the decision is not replaced without consent', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const asked: SeedConfirmInfo[] = []
    const target = await harness({ memory: true })
    try {
      const definition = fake(calls, {
        onResolve: () => target.exec(EXISTING),
      })
      const { service: startup, logs, warnings } = service(target, definition, async (info) => {
        asked.push(info)
        return false
      })
      expect(await startup.startup()).toEqual({ action: 'skipped-not-empty', message: SKIPPED_NOT_EMPTY_MESSAGE, refused: true })
      expect(asked).toHaveLength(1)
      expect(logs).toContain(SKIPPED_NOT_EMPTY_MESSAGE)
      expect(warnings).toEqual([])
      expect(calls.apply).toBe(0)
      expect(await target.query('SELECT id FROM demo_existing')).toHaveLength(2)
    }
    finally {
      await target.close()
    }
  })

  it('data without state, confirm answers yes → seeded with @pre-seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const target = await harness({ initial: EXISTING })
    try {
      const { service: startup } = service(target, fake(calls), async () => true)
      const result = await startup.startup()
      expect(result).toMatchObject({
        action: 'seeded',
        result: { preSeedSnapshot: true, tableCount: 1 },
      })
      expect(await days(target)).toEqual(['seeded'])
    }
    finally {
      await target.close()
    }
  })

  it('a seed error → failed, logged, never thrown', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const target = await harness({ memory: true })
    try {
      const { service: startup, logs } = service(target, fake(calls, { failResolve: true }))
      expect(await startup.startup()).toEqual({
        action: 'failed',
        error: { code: 'SEED_SOURCE_UNAVAILABLE', message: 'acme/app-testdata is not reachable' },
        during: 'seed',
      })
      expect(logs.some(line => line.includes('SEED_SOURCE_UNAVAILABLE'))).toBe(true)
      expect(await readSeedState(target.homeDir, silentLogger)).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('a failed after command logs its last output lines', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ memory: true })
    try {
      const { service: startup, logs } = service(target, fake(newCalls(), { afterOutput: 'connecting\n\nmigration 0002 failed\n' }))
      expect(await startup.startup()).toMatchObject({
        action: 'failed',
        error: { code: 'SEED_FAILED' },
      })
      expect(logs.filter(line => line.startsWith('after: '))).toEqual([
        'after: connecting',
        'after: migration 0002 failed',
      ])
    }
    finally {
      await target.close()
    }
  })

  it('propagates ABORTED', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const calls = newCalls()
    const target = await harness({ memory: true })
    try {
      const { service: startup } = service(target, fake(calls))
      const controller = new AbortController()
      controller.abort()
      expect((await rejection(startup.startup({ signal: controller.signal }))).code).toBe('ABORTED')
      await startup.close()
      expect((await rejection(startup.startup())).code).toBe('ABORTED')
      expect(calls.apply).toBe(0)
    }
    finally {
      await target.close()
    }
  })
})

interface SeededRow {
  name: string
  next: FakeOptions
  auto?: SeedAuto
  action: 'none' | 'refreshed' | 'hint'
  refresh: number
  message?: string
}

const seededRows: SeededRow[] = [
  {
    name: 'refresh mode, stale',
    next: { stale: true },
    action: 'refreshed',
    refresh: 1,
  },
  {
    name: 'refresh mode, refresh param changed',
    next: {
      values: { 'demo.day': '2026-06-08' },
    },
    action: 'refreshed',
    refresh: 1,
  },
  {
    name: 'refresh mode, current',
    next: {},
    action: 'none',
    refresh: 0,
  },
  {
    name: 'refresh mode, stale unknown',
    next: { stale: null },
    action: 'none',
    refresh: 0,
  },
  {
    name: 'if-empty, stale',
    next: { stale: true, auto: 'if-empty' },
    action: 'none',
    refresh: 0,
  },
  {
    name: 'if-empty, refresh param changed',
    next: {
      auto: 'if-empty',
      values: { 'demo.day': '2026-06-08' },
    },
    action: 'none',
    refresh: 0,
  },
  {
    name: 'auto false override, stale',
    next: { stale: true },
    auto: false,
    action: 'none',
    refresh: 0,
  },
  {
    name: 'non-refresh param changed',
    next: {
      stale: true,
      values: { 'demo.day': '2026-06-08', 'demo.label': 'other' },
    },
    action: 'hint',
    refresh: 0,
    message: 'seed params changed (demo.label); run sidegres seed to apply',
  },
  {
    name: 'source changed',
    next: { stale: true, id: 'custom:acme/other-testdata', label: 'acme/other-testdata' },
    action: 'hint',
    refresh: 0,
    message: 'seed source changed (acme/app-testdata → acme/other-testdata); run sidegres seed to switch',
  },
  {
    name: 'pinned version changed',
    next: { stale: true, pinnedVersion: 'v2' },
    action: 'hint',
    refresh: 0,
    message: 'seed version changed (v1 → v2); run sidegres seed to switch',
  },
  {
    name: 'pinned version with control characters',
    next: { stale: true, pinnedVersion: 'v2\u001B[2J' },
    action: 'hint',
    refresh: 0,
    message: 'seed version changed (v1 → v2\\u001b[2J); run sidegres seed to switch',
  },
  {
    name: 'source changed, label with control characters',
    next: { stale: true, id: 'custom:acme/other-testdata', label: 'acme/\u001B[2Jother' },
    action: 'hint',
    refresh: 0,
    message: 'seed source changed (acme/app-testdata → acme/\\u001b[2Jother); run sidegres seed to switch',
  },
  {
    name: 'refresh mode, stale, no refresh step',
    next: { stale: true, refresh: false },
    action: 'none',
    refresh: 0,
  },
  {
    name: 'pinned version unchanged, stale',
    next: { stale: true, pinnedVersion: 'v1' },
    action: 'refreshed',
    refresh: 1,
  },
]

describe('seedService.startup with seed state', () => {
  it.each(seededRows)('$name → $action', { timeout: HEAVY_TIMEOUT_MS }, async (row) => {
    const first = newCalls()
    const target = await harness({
      memory: true,
      definition: () => fake(first),
    })
    try {
      await target.service.run()
      const before = await readFile(seedStateFile(target.homeDir), 'utf8')
      const calls = newCalls()
      const { service: startup, logs } = service(target, fake(calls, row.next))
      const result = await startup.startup(row.auto === undefined
        ? {}
        : { auto: row.auto })
      expect(result.action).toBe(row.action)
      expect(calls.refresh).toBe(row.refresh)
      expect(calls.resolve).toBe(0)
      if (row.message !== undefined) {
        // `summary`: the message without the CLI command (the TUI shows its own way).
        expect(result).toEqual({
          action: 'hint',
          message: row.message,
          summary: row.message.replace(/; run sidegres .*$/, ''),
        })
        expect(logs).not.toContain(row.message)
      }
      if (result.action === 'refreshed') {
        expect(result.result.operation).toBe('seed.refresh')
        const day = row.next.values?.['demo.day'] ?? '2026-06-01'
        expect(await days(target)).toEqual([day])
        expect(await readSeedState(target.homeDir, silentLogger)).toMatchObject({
          params: { 'demo.day': day },
          configParams: { 'demo.day': day },
        })
      }
      else {
        expect(await days(target)).toEqual(['seeded'])
        expect(await readFile(seedStateFile(target.homeDir), 'utf8')).toBe(before)
      }
    }
    finally {
      await target.close()
    }
  })

  it('empty database with seed state → full seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const first = newCalls()
    const target = await harness({
      memory: true,
      definition: () => fake(first),
    })
    try {
      await target.service.run()
      await target.exec('DROP TABLE demo_items')
      const calls = newCalls()
      const { service: startup } = service(target, fake(calls, { stale: true }))
      const result = await startup.startup()
      expect(result).toMatchObject({
        action: 'seeded',
        result: { operation: 'seed', tableCount: 1 },
      })
      expect(calls).toMatchObject({ apply: 1, refresh: 0 })
      expect(await days(target)).toEqual(['seeded'])
    }
    finally {
      await target.close()
    }
  })

  it('a failed staleness check is not cached', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const first = newCalls()
    const target = await harness({
      memory: true,
      definition: () => fake(first),
    })
    try {
      await target.service.run()
      const calls = newCalls()
      const { service: startup } = service(target, fake(calls, { stale: 'throw' }))
      expect(await startup.startup()).toEqual({ action: 'none' })
      expect(calls.stale).toBe(1)
      expect((await startup.status()).stale).toBeNull()
      expect(calls.stale).toBe(2)
    }
    finally {
      await target.close()
    }
  })

  it('a failed refresh is rolled back and leaves the state untouched', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const first = newCalls()
    const target = await harness({
      memory: true,
      definition: () => fake(first),
    })
    try {
      await target.service.run()
      const before = await readFile(seedStateFile(target.homeDir), 'utf8')
      const calls = newCalls()
      const { service: startup, logs } = service(target, fake(calls, { stale: true, failRefresh: true }))
      const result = await startup.startup()
      expect(result).toMatchObject({
        action: 'failed',
        error: { code: 'SEED_FAILED' },
        during: 'refresh',
      })
      expect(calls.refresh).toBe(1)
      expect(logs.some(line => line.includes('SEED_FAILED'))).toBe(true)
      expect(await days(target)).toEqual(['seeded'])
      expect(await readFile(seedStateFile(target.homeDir), 'utf8')).toBe(before)
      expect(await target.query('SELECT 1 AS ok')).toEqual([
        { ok: 1 },
      ])
    }
    finally {
      await target.close()
    }
  })

  it.each(['reset', 'undo'] as const)('a successful %s clears the startup error', { timeout: HEAVY_TIMEOUT_MS }, async (action) => {
    const first = newCalls()
    const target = await harness({
      initial: EXISTING,
      definition: () => fake(first),
    })
    try {
      await target.service.run({ confirm: true })
      const refreshFailures = { left: 1 }
      const { service: startup } = service(target, fake(newCalls(), { stale: true, refreshFailures }))
      expect(await startup.startup()).toMatchObject({ action: 'failed', during: 'refresh' })
      expect((await startup.summary()).startupError).toMatchObject({ code: 'SEED_FAILED' })
      if (action === 'reset')
        await startup.reset()
      else
        await startup.undo()
      expect((await startup.summary()).startupError).toBeNull()
    }
    finally {
      await target.close()
    }
  })

  it('a broken home manifest is parsed once, not on every summary poll', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({ memory: true })
    try {
      await target.service.run()
      const state = await readSeedState(target.homeDir, silentLogger)
      const name = state?.files.manifest
      expect(name).toEqual(expect.any(String))
      await writeFile(join(seedFilesDir(target.homeDir), name ?? ''), '{ broken')
      const debug: string[] = []
      const poller = new SeedService({
        transfer: target.transfer,
        definition: localDir('./testdata'),
        logger: {
          ...silentLogger,
          debug: (message: string) => debug.push(message),
        },
        configDir: target.configDir,
      })
      for (let poll = 0; poll < 3; poll++)
        expect((await poller.summary()).label).toBe('local:./testdata')
      expect(debug.filter(line => line.includes('home manifest unreadable'))).toHaveLength(1)
    }
    finally {
      await target.close()
    }
  })
})

describe('seedService.startup and expired overrides', () => {
  it('stores the retired override when the config moves to its value, so a later config change refreshes', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const calls = newCalls()
    const start = (day: string) => service(target, fake(calls, {
      auto: 'refresh',
      values: { 'demo.day': day },
    })).service
    try {
      await start('A').run()
      await start('A').refresh({
        params: { 'demo.day': 'B' },
      })
      expect(await days(target)).toEqual(['B'])
      expect(await start('B').startup()).toEqual({ action: 'none' })
      expect((await readSeedState(target.homeDir, silentLogger))?.overrides).toEqual({})
      expect((await start('A').startup()).action).toBe('refreshed')
      expect(await days(target)).toEqual(['A'])
    }
    finally {
      await target.close()
    }
  })
})

describe('seedService after a source switch in the config', () => {
  it('refuses verify and offers no live actions until the next seed', { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const target = await harness({
      definition: () => null,
    })
    const calls = newCalls()
    const verify = async () => [
      { id: 'items', title: 'items exist', ok: true },
    ]
    try {
      await service(target, Object.freeze({
        ...fake(calls, { id: 'custom:first' }),
        verify,
      })).service.run()
      const switched = service(target, Object.freeze({
        ...fake(calls, { id: 'custom:second', label: 'acme/other-testdata', stale: true }),
        verify,
      })).service
      const error = await rejection(switched.verify())
      expect(error.code).toBe('USAGE')
      expect(error.message).toContain('seed source changed')
      const summary = await switched.summary()
      expect(summary).toMatchObject({
        sourceChanged: true,
        canRefresh: false,
        canReset: false,
        canVerify: false,
        stale: null,
      })
      expect(seedStateLines(summary)).toContain('source changed, seed again to switch')
      expect(calls.stale).toBe(1)
    }
    finally {
      await target.close()
    }
  })
})
