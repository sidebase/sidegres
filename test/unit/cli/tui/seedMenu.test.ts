import type { StatusResult } from '../../../../src/index.ts'
import type { SeedResult, SeedVerifyResult } from '../../../../src/seed/index.ts'
import type { SeedResetOptions, SeedRunOptions } from '../../../../src/seed/SeedService.ts'
import type { OperationOptions } from '../../../../src/transfer/index.ts'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runReset } from '../../../../src/cli/tui/actions/resetUndo.ts'
import { HINT_WIDTH, runSeedMenuRound, seedMenuHeader, seedMenuOptions } from '../../../../src/cli/tui/actions/seedMenu.ts'
import { runSeedAgain } from '../../../../src/cli/tui/actions/seedRun.ts'
import { VERIFY_SCHEMA_HINT } from '../../../../src/cli/tui/actions/verify.ts'
import { createGuide } from '../../../../src/cli/tui/guide.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { seedMenuReasons, seedStateLines } from '../../../../src/cli/ui/seedMenu.ts'
import { SidegresError } from '../../../../src/errors.ts'
import { FakeTty, flush, screen, textSink } from '../../../helpers/fakeTty.ts'

type SeedSummary = NonNullable<StatusResult['seed']>

function seedSummary(patch: Partial<SeedSummary> = {}): SeedSummary {
  return {
    label: 'acme/app-testdata',
    version: 'v1',
    seededAt: '2026-12-03T10:41:00.000Z',
    refreshedAt: null,
    stale: false,
    newerVersion: null,
    running: null,
    startupError: null,
    canRefresh: true,
    canReset: true,
    canUndo: true,
    canVerify: true,
    refreshParams: ['demo.target_date'],
    params: { 'demo.target_date': '2026-12-08' },
    hasRefreshStep: true,
    memory: false,
    hasStaleCheck: true,
    ...patch,
  }
}

const SEED_RESULT: SeedResult = {
  operation: 'seed',
  label: 'acme/app-testdata',
  version: 'v2',
  tableCount: 151,
  rowCount: 24_880,
  after: 'pnpm',
  afterDurationMs: 2000,
  afterLines: 2,
  afterChangedSchema: false,
  verify: { total: 12, failed: [] },
  params: { 'demo.target_date': '2026-12-08' },
  seedSnapshot: true,
  preSeedSnapshot: true,
  fromCache: false,
  durationMs: 41_000,
}

const INFO = {
  tableCount: 3,
  rowCount: 10,
  label: 'acme/app-testdata',
  version: 'v2',
  memory: false,
}

function fakeService() {
  return {
    run: vi.fn(async (options?: SeedRunOptions): Promise<SeedResult> => {
      options?.onProgress?.({ phase: 'resolve' })
      options?.onProgress?.({ phase: 'checksum' })
      if (options?.ask !== undefined && options.confirm !== true && !await options.ask(INFO))
        throw new SidegresError('SEED_DATA_PRESENT', 'The database has 3 tables and 10 rows')
      options?.onProgress?.({
        phase: 'apply',
        done: 1,
        total: 2,
        detail: 'data.sql',
      })
      options?.onProgress?.({ phase: 'after' })
      options?.onProgress?.({ phase: 'after', done: 0, detail: 'pnpm' })
      options?.onAfterLine?.('Applying migration 1', 'stdout')
      options?.onAfterLine?.('All migrations have been successfully applied.', 'stdout')
      return SEED_RESULT
    }),
    refresh: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.refresh' })),
    reset: vi.fn(async (_options?: SeedResetOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.reset' })),
    undo: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => ({ ...SEED_RESULT, operation: 'seed.undo' })),
    verify: vi.fn(async (_options?: OperationOptions): Promise<SeedVerifyResult> => ({ total: 12, failed: [] })),
    checkRefreshParams: vi.fn(async () => []),
    refreshPreview: vi.fn(async () => ({})),
  }
}

beforeEach(() => {
  vi.stubEnv('CI', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(summary: SeedSummary | null = seedSummary(), readStatus?: () => Promise<SeedSummary | null>, showAfterOutput = true) {
  const input = new FakeTty()
  const output = Object.assign(textSink(), { isTTY: true, columns: 100 })
  const logs = textSink()
  const logger = createCliLogger({
    level: 'info',
    tty: false,
    noColor: true,
    stdout: logs,
    stderr: logs,
  })
  const controller = new AbortController()
  const service = fakeService()
  const status = vi.fn(readStatus ?? (async () => summary))
  const recorded: string[] = []
  // The loop of the interactive flow: rounds on one guide until Esc.
  const guide = createGuide(output, () => logger.written)
  const done = (async () => {
    while (!controller.signal.aborted) {
      const session = createTuiSession({
        input,
        output,
        logger,
        signal: controller.signal,
        onInterrupt: () => controller.abort(),
        guide,
      })
      try {
        const { round } = await runSeedMenuRound(session, {
          service,
          status,
          signal: controller.signal,
          showAfterOutput: () => showAfterOutput,
          recordAfterLine: line => recorded.push(line),
        })
        if (round !== 'again')
          return round
      }
      finally {
        session.dispose()
      }
    }
    return 'end'
  })()
  const plain = () => stripVTControlCharacters(output.text)
  /** Waits until `text` was written `times` times. */
  async function until(text: string, times = 1) {
    for (let round = 0; round < 500; round++) {
      if (plain().split(text).length - 1 >= times)
        return
      await flush()
    }
    throw new Error(`"${text}" not shown ${times}x:\n${plain()}`)
  }
  async function press(keys: string) {
    input.press(keys)
    await flush()
  }
  async function escape() {
    input.press('\u001B')
    await new Promise(resolve => setTimeout(resolve, 80))
  }
  return {
    recorded,
    input,
    output,
    logs,
    logger,
    controller,
    service,
    status,
    done,
    plain,
    until,
    press,
    escape,
  }
}

describe('seedMenuReasons', () => {
  it('has no reasons when everything can run', () => {
    expect(seedMenuReasons(seedSummary())).toEqual({})
  })

  it('explains each unavailable action', () => {
    expect(seedMenuReasons(seedSummary({
      seededAt: null,
      version: null,
      canReset: false,
      canUndo: false,
    }))).toEqual({
      f: 'not seeded',
      d: 'not seeded',
      r: 'not seeded',
      u: 'no @pre-seed',
      v: 'not seeded',
    })
    expect(seedMenuReasons(seedSummary({
      hasRefreshStep: false,
      canRefresh: false,
      memory: true,
      canUndo: false,
      canVerify: false,
    }))).toEqual({
      f: 'no refresh step in this seed',
      d: 'no refresh step in this seed',
      u: 'memory server',
      v: 'no verify step',
    })
    expect(seedMenuReasons(seedSummary({ refreshParams: [], canReset: false }))).toEqual({
      d: 'no refresh params',
      r: 'no @seed snapshot',
    })
    expect(seedMenuReasons(seedSummary({ detached: true, canRefresh: false }))).toMatchObject({
      f: 'data replaced since the seed',
    })
  })

  it('shows disabled options with their reason', () => {
    const options = seedMenuOptions(seedSummary({ canUndo: false }))
    expect(options.find(option => option.value === 'u')).toEqual({
      value: 'u',
      label: 'Undo last seed',
      hint: 'no @pre-seed',
      disabled: true,
    })
    expect(options.find(option => option.value === 'f')?.hint).toBe('re-apply with demo.target_date=2026-12-08')
  })

  it('keeps every hint within one line at 80 columns', () => {
    const summary = seedSummary({
      refreshParams: ['a'],
      params: { a: 'x' },
    })
    expect(seedMenuOptions(summary).find(option => option.value === 'f')?.hint).toBe('re-apply with a=x')
    for (const option of seedMenuOptions(seedSummary()))
      expect(option.hint?.length ?? 0).toBeLessThanOrEqual(HINT_WIDTH)
  })
})

describe('seed menu rounds', () => {
  it('shows the state as a compact header and the menu; Esc goes back and flushes held logs', async () => {
    const { until, escape, done, plain, logger, logs, output } = setup(seedSummary({ canUndo: false }))
    await until('◆  Seed menu')
    logger.info('while open')
    expect(screen(output.text)).toContain('◆  Seed menu\n│  acme/app-testdata v1\n│  seeded 2026-12-03')
    expect(plain()).toMatch(/│ {2}seeded [^\n]* · stale no\n│\n│ {2}● s {2}Seed again/)
    expect(plain()).toContain('│  ↑↓ Enter · letter · Esc back')
    expect(plain()).toMatch(/○ u {2}Undo last seed +no @pre-seed/)
    expect(logs.text).toBe('')
    await escape()
    expect(await done).toBe('back')
    expect(logs.text).toContain('while open')
    // Esc leaves no state box or menu behind.
    expect(screen(output.text)).toBe('│')
  })

  it('seeds again after one confirm, shows phases, after lines and the result, then reopens', async () => {
    const { until, press, escape, done, plain, service, output } = setup()
    await until('◆  Seed menu')
    await press('s')
    await until('Replace the database?')
    expect(plain()).toContain('3 tables and 10 rows → acme/app-testdata v2')
    expect(plain()).toContain('│  Your data is kept as @pre-seed\n')
    // `y` submits a clack confirm at once.
    await press('y')
    await until('◆  Seed menu', 2)
    expect(service.run).toHaveBeenCalledOnce()
    const text = plain()
    expect(text).toContain('Applying SQL statements data.sql 1 / 2')
    expect(text).toContain('All migrations have been successfully applied.')
    expect(text).toContain('✓  Seeded acme/app-testdata v2 in 41s')
    // No next-step line when the menu reopens right after the result.
    expect(screen(output.text)).toMatch(/after +finished in 2s \(2 lines\)\n│\n◆ {2}Seed menu/)
    expect(text).toMatch(/rows +24,880/)
    expect(text).toContain('12/12 ok')
    expect(text).toContain('finished in 2s (2 lines)')
    await escape()
    await done
  })

  it('data that appeared during the build: asks, then seeds the same release again with consent', async () => {
    const { until, press, escape, done, plain, service } = setup()
    service.run.mockImplementationOnce(async () => {
      throw new SidegresError('SEED_DATA_PRESENT', 'The database has 1 table and 2 rows; seeding replaces them', {
        details: { ...INFO, tableCount: 1, rowCount: 2 },
      })
    })
    await until('◆  Seed menu')
    await press('s')
    await until('Replace the database?')
    expect(plain()).toContain('1 table and 2 rows → acme/app-testdata v2')
    await press('y')
    await until('◆  Seed menu', 2)
    expect(service.run).toHaveBeenCalledTimes(2)
    expect(service.run.mock.calls[1]?.[0]).toMatchObject({ confirm: true, expectVersion: 'v2' })
    expect(plain()).toContain('✓  Seeded acme/app-testdata v2')
    await escape()
    await done
  })

  it('data that appeared during the build: No cancels', async () => {
    const { until, press, escape, done, service } = setup()
    service.run.mockImplementationOnce(async () => {
      throw new SidegresError('SEED_DATA_PRESENT', 'The database has 1 table and 2 rows; seeding replaces them', {
        details: { ...INFO, tableCount: 1, rowCount: 2 },
      })
    })
    await until('◆  Seed menu')
    await press('s')
    await until('Replace the database?')
    await press('\r')
    await until('Seed cancelled')
    expect(service.run).toHaveBeenCalledOnce()
    await until('◆  Seed menu', 2)
    await escape()
    await done
  })

  it('without debug logging: the after block and its line count, not its output', async () => {
    const { until, press, escape, done, plain, recorded } = setup(seedSummary(), undefined, false)
    await until('◆  Seed menu')
    await press('s')
    await until('Replace the database?')
    await press('y')
    await until('◆  Seed menu', 2)
    // Still recorded for the recent log.
    expect(recorded).toEqual(['Applying migration 1', 'All migrations have been successfully applied.'])
    expect(plain()).not.toContain('Applying migration 1')
    expect(plain()).not.toContain('All migrations have been successfully applied.')
    expect(plain()).toContain('after finished in')
    expect(plain()).toContain('finished in 2s (2 lines)')
    await escape()
    await done
  })

  it('cancels seed again with the default No', async () => {
    const { until, press, escape, done, plain } = setup()
    await until('◆  Seed menu')
    await press('s')
    await until('Replace the database?')
    await press('\r')
    await until('Seed cancelled')
    expect(plain()).not.toContain('▲')
    await until('◆  Seed menu', 2)
    await escape()
    await done
  })

  it('resets after a confirm and cancels undo', async () => {
    const { until, press, escape, done, plain, service } = setup()
    await until('◆  Seed menu')
    await press('r')
    await until('Reset to @seed?')
    expect(plain()).toContain('Back to @seed from 2026-12-03')
    // `y` submits a clack confirm at once.
    await press('y')
    await until('Reset to the seeded state acme/app-testdata v2')
    expect(service.reset).toHaveBeenCalledOnce()
    await until('◆  Seed menu', 2)
    await press('u')
    await until('Undo the last seed?')
    expect(plain()).toContain('│  The seed state is removed\n')
    await press('\r')
    await until('Undo cancelled')
    expect(service.undo).not.toHaveBeenCalled()
    await until('◆  Seed menu', 3)
    await escape()
    await done
  })

  it('shows passed and failed checks', async () => {
    const { until, press, escape, done, plain, service } = setup()
    await until('◆  Seed menu')
    await press('v')
    await until('12/12 checks passed')
    service.verify.mockResolvedValueOnce({
      total: 12,
      failed: [
        { id: 'users', title: 'every user has a role', ok: false },
      ],
    })
    await until('◆  Seed menu', 2)
    await press('v')
    await until('Verify failed: 1 of 12 checks failed')
    expect(plain()).toContain('✗ users  every user has a role')
    await until('◆  Seed menu', 3)
    await escape()
    await done
  })

  const sqlError = () => Object.assign(new Error('column "value" does not exist'), { code: '42703' })
  it.each([
    [
      'an SQL error and after: the release schema hint',
      true,
      'Seed verify failed: column "value" does not exist',
      sqlError(),
      true,
      'Verify failed: column "value" does not exist',
    ],
    [
      'a malformed verify result, also with after: the default hint',
      true,
      'Seed verify must return { id: string, title: string, ok: boolean }[]',
      undefined,
      false,
      'Verify failed',
    ],
    [
      'a verify SQL error without after: the default hint',
      false,
      'Seed verify failed: column "value" does not exist',
      sqlError(),
      false,
      'Verify failed: column "value" does not exist',
    ],
  ])('verify failing with %s', async (_name, hasAfter, message, cause, hinted, title) => {
    const { until, press, escape, done, plain, service } = setup(seedSummary({ hasAfter }))
    service.verify.mockRejectedValueOnce(new SidegresError('SEED_FAILED', message, {
      details: { phase: 'verify' },
      ...(cause === undefined
        ? {}
        : { cause }),
    }))
    await until('◆  Seed menu')
    await press('v')
    await until(title)
    if (hinted) {
      expect(plain().replace(/\s*\n│ +/g, ' ')).toContain(VERIFY_SCHEMA_HINT)
    }
    else {
      expect(plain()).not.toContain(VERIFY_SCHEMA_HINT)
      expect(plain()).toContain('the live data is unchanged')
    }
    await until('◆  Seed menu', 2)
    await escape()
    await done
  })

  it('ends a failing action in an error block and reopens the menu', async () => {
    const { until, press, escape, done, plain, service } = setup()
    service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: relation "x" does not exist. The data is unchanged.', {
      details: { phase: 'refresh' },
    }))
    await until('◆  Seed menu')
    await press('f')
    await until('Refresh failed: relation "x" does not exist')
    expect(plain()).toContain('SEED_FAILED')
    // Fallback declined with Esc.
    await until('◆  Seed again instead?')
    await escape()
    await until('◆  Seed menu', 2)
    await escape()
    await done
  })

  it('stops without a result on shutdown', async () => {
    const { until, press, done, plain, service, controller } = setup()
    service.verify.mockImplementationOnce(async () => {
      controller.abort()
      throw new SidegresError('ABORTED', 'aborted')
    })
    await until('◆  Seed menu')
    await press('v')
    await done
    expect(plain()).not.toContain('Verify failed')
    expect(plain()).not.toContain('checks passed')
  })

  it('ends with an error block when the status cannot be read', async () => {
    const { done, plain } = setup(seedSummary(), async () => {
      throw new SidegresError('CONTROL_UNAVAILABLE', 'status failed')
    })
    expect(await done).toBe('end')
    expect(plain()).toContain('✗  Seed status failed: status failed')
    expect(plain()).not.toContain('Seed menu')
  })

  it('ends with a neutral block without a configured seed', async () => {
    const { done, plain } = setup(null)
    await done
    expect(plain()).toContain('No seed configured')
  })
})

function direct(run: (options?: SeedRunOptions) => Promise<SeedResult>) {
  const input = new FakeTty()
  const output = Object.assign(textSink(), { isTTY: true, columns: 120 })
  const logger = createCliLogger({
    level: 'info',
    tty: false,
    noColor: true,
    stdout: textSink(),
    stderr: textSink(),
  })
  const controller = new AbortController()
  const session = createTuiSession({
    input,
    output,
    logger,
    signal: controller.signal,
    onInterrupt: () => controller.abort(),
  })
  const service = {
    ...fakeService(),
    run: vi.fn(run),
  }
  const done = runSeedAgain({
    session,
    service,
    summary: seedSummary(),
    signal: controller.signal,
  })
  const plain = () => stripVTControlCharacters(output.text)
  async function until(text: string) {
    for (let round = 0; round < 500; round++) {
      if (plain().includes(text))
        return
      await flush()
    }
    throw new Error(`"${text}" not shown:\n${plain()}`)
  }
  return {
    input,
    output,
    service,
    done,
    plain,
    until,
    session,
  }
}

describe('seed again', () => {
  async function asking(info: { tableCount: number, rowCount: number, label: string, version: string, memory: boolean }) {
    return direct(async (options) => {
      if (options?.ask !== undefined && !await options.ask(info))
        throw new SidegresError('SEED_DATA_PRESENT', 'data present')
      return SEED_RESULT
    })
  }

  it('escapes control characters of label and version in the note', async () => {
    const t = await asking({ ...INFO, label: 'acme/\u001B[2Japp', version: 'v1\u001B[1A\rYes' })
    await t.until('Replace the database?')
    expect(t.plain()).toContain('acme/\\u001b[2Japp v1\\u001b[1A\\u000dYes')
    expect(t.output.text).not.toContain('\u001B[2J')
    expect(t.output.text).not.toContain('\u001B[1A\r')
    t.input.press('n')
    expect(await t.done).toMatchObject({ status: 'neutral', title: 'Seed cancelled' })
  })

  it('says the current data is lost on a memory server', async () => {
    const t = await asking({ ...INFO, memory: true })
    await t.until('Replace the database?')
    expect(t.plain()).toContain('│  The current data is lost (memory server)\n')
    expect(t.plain()).not.toContain('@pre-seed')
    t.input.press('n')
    await t.done
  })

  it('seeds an empty database without a question', async () => {
    // The service asks only when data is present.
    const t = direct(async () => SEED_RESULT)
    expect(await t.done).toMatchObject({ status: 'ok', title: 'Seeded acme/app-testdata v2' })
    expect(t.service.run).toHaveBeenCalledOnce()
    expect(t.plain()).not.toContain('Replace the database?')
  })
})

describe('seedMenuHeader', () => {
  it('puts the source on the first line and the state on one more', () => {
    expect(seedMenuHeader(seedSummary({ newerVersion: 'v3' }))).toEqual([
      'acme/app-testdata v1',
      expect.stringMatching(/^seeded .* · stale no · newer v3 available$/),
    ])
    expect(seedMenuHeader(seedSummary({ seededAt: null }))).toEqual(['acme/app-testdata v1', 'not seeded'])
  })
})

describe('seedStateLines', () => {
  it('shows the new source without the old version once the source changed', () => {
    const summary = seedSummary({ label: 'local:./other', version: 'v1', sourceChanged: true })
    expect(seedStateLines(summary).slice(0, 2)).toEqual(['local:./other', 'source changed, seed again to switch'])
    expect(seedMenuOptions(summary).find(option => option.value === 's')?.hint).toBe('replace the data; current kept as @pre-seed')
  })

  it('shows stale unknown only when a stale check exists', () => {
    expect(seedStateLines(seedSummary({ stale: null, hasStaleCheck: true }))).toContain('stale unknown')
    const withoutCheck = seedStateLines(seedSummary({ stale: null, hasStaleCheck: false }))
    expect(withoutCheck.some(line => line.startsWith('stale'))).toBe(false)
    expect(seedStateLines(seedSummary({ stale: null, hasStaleCheck: true, detached: true }))).not.toContain('stale unknown')
  })

  it('escapes control characters of label, version and newer version', () => {
    const lines = seedStateLines(seedSummary({ label: 'acme/\u001B[2Japp', version: 'v1\u001B[1A', newerVersion: 'v2\u0007' }))
    expect(lines[0]).toBe('acme/\\u001b[2Japp v1\\u001b[1A')
    expect(lines.join('\n')).toContain('newer v2\\u0007 available')
    expect(lines.some(line => line.includes('\u001B') || line.includes('\u0007'))).toBe(false)
  })
})

describe('reset', () => {
  it('streams the after step of a memory-server reset into the after log', async () => {
    const t = direct(async () => SEED_RESULT)
    await t.done
    t.service.reset.mockImplementationOnce(async (options) => {
      options?.onProgress?.({ phase: 'after', done: 0, detail: 'pnpm' })
      options?.onAfterLine?.('migrated on reset', 'stdout')
      options?.onAfterEnd?.(1200)
      options?.onProgress?.({ phase: 'checks' })
      return { ...SEED_RESULT, operation: 'seed.reset', afterDurationMs: 1200 }
    })
    const done = runReset({
      session: t.session,
      service: t.service,
      summary: seedSummary(),
      signal: new AbortController().signal,
      showAfterOutput: () => true,
    })
    await t.until('Reset to @seed?')
    t.input.press('y')
    const block = await done
    expect(t.service.reset.mock.calls[0]?.[0]?.onAfterEnd).toBeTypeOf('function')
    expect(block).toMatchObject({ status: 'ok' })
    expect(t.plain()).toContain('after: pnpm')
    expect(t.plain()).toContain('migrated on reset')
    expect(t.plain()).toContain('after finished in 1s')
  })
})
