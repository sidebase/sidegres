import type { SeedActionContext } from '../../../../src/cli/tui/actions/context.ts'
import type { StatusResult } from '../../../../src/index.ts'
import type { SeedResult, SeedVerifyResult } from '../../../../src/seed/index.ts'
import type { ParamIssue } from '../../../../src/seed/params.ts'
import type { SeedRefreshOptions, SeedRunOptions } from '../../../../src/seed/SeedService.ts'
import type { OperationOptions } from '../../../../src/transfer/index.ts'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dateError, runRefresh, runRefreshWithValues } from '../../../../src/cli/tui/actions/refresh.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { SidegresError } from '../../../../src/errors.ts'
import { FakeTty, flush, textSink, useKnownTerminal } from '../../../helpers/fakeTty.ts'

useKnownTerminal()

type SeedSummary = NonNullable<StatusResult['seed']>

const SUMMARY: SeedSummary = {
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
  refreshParams: [
    'demo.target_date',
    'demo.enabled',
    'demo.count',
    'demo.label',
  ],
  params: {},
  hasRefreshStep: true,
  memory: false,
  hasStaleCheck: true,
  refreshParamFields: [
    {
      key: 'demo.target_date',
      type: 'date',
      description: 'Monday of the target week',
    },
    {
      key: 'demo.enabled',
      type: 'boolean',
      description: null,
    },
    {
      key: 'demo.count',
      type: 'number',
      description: null,
    },
    {
      key: 'demo.label',
      type: 'string',
      description: null,
    },
  ],
}

const RESULT: SeedResult = {
  operation: 'seed.refresh',
  label: 'acme/app-testdata',
  version: 'v1',
  tableCount: 3,
  rowCount: 12,
  after: null,
  afterDurationMs: null,
  afterLines: 0,
  afterChangedSchema: false,
  verify: null,
  params: {},
  seedSnapshot: false,
  preSeedSnapshot: false,
  fromCache: false,
  durationMs: 1000,
}

function fakeService() {
  return {
    run: vi.fn(async (options?: SeedRunOptions): Promise<SeedResult> => {
      if (options?.ask !== undefined && !await options.ask({
        tableCount: 3,
        rowCount: 12,
        label: 'acme/app-testdata',
        version: 'v1',
        memory: false,
      })) {
        throw new SidegresError('SEED_DATA_PRESENT', 'data present')
      }
      return { ...RESULT, operation: 'seed' }
    }),
    refresh: vi.fn(async (_options?: SeedRefreshOptions): Promise<SeedResult> => RESULT),
    reset: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => RESULT),
    undo: vi.fn(async (_options?: OperationOptions): Promise<SeedResult> => RESULT),
    verify: vi.fn(async (_options?: OperationOptions): Promise<SeedVerifyResult> => ({ total: 1, failed: [] })),
    checkRefreshParams: vi.fn(async (_params: Record<string, unknown>): Promise<ParamIssue[]> => []),
    refreshPreview: vi.fn(async (): Promise<Record<string, unknown>> => ({
      'demo.target_date': '2026-12-08',
      'demo.enabled': true,
      'demo.count': 5,
      'demo.label': null,
    })),
  }
}

beforeEach(() => {
  vi.stubEnv('CI', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(summary: SeedSummary = SUMMARY) {
  const input = new FakeTty()
  const output = Object.assign(textSink(), { isTTY: true, columns: 100 })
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
  const service = fakeService()
  const context: SeedActionContext = {
    session,
    service,
    summary,
    signal: controller.signal,
  }
  const plain = () => stripVTControlCharacters(output.text)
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
  return {
    session,
    service,
    context,
    plain,
    until,
    press,
    input,
  }
}

/** Fills the four fields: date text, boolean, number, string. */
async function fill(t: ReturnType<typeof setup>, answers: { date?: string, enabled?: 'k' | 'y' | 'n', count?: string, label?: string } = {}) {
  await t.until('◆  demo.target_date')
  if (answers.date !== undefined)
    await t.press(answers.date)
  await t.press('\r')
  await t.until('◆  demo.enabled')
  await t.press(answers.enabled ?? 'k')
  await t.until('◆  demo.count')
  if (answers.count !== undefined)
    await t.press(answers.count)
  await t.press('\r')
  await t.until('◆  demo.label')
  if (answers.label !== undefined)
    await t.press(answers.label)
  await t.press('\r')
}

/** The fields after the date, left unchanged. */
async function fillAfterDate(t: ReturnType<typeof setup>) {
  await t.until('◆  demo.enabled')
  await t.press('k')
  await t.until('◆  demo.count')
  await t.press('\r')
  await t.until('◆  demo.label')
  await t.press('\r')
}

describe('dateError', () => {
  it('uses the seed date rules: no year 0', () => {
    expect(dateError('2026-02-28')).toBeUndefined()
    expect(dateError('')).toBeUndefined()
    expect(dateError('-')).toBeUndefined()
    expect(dateError('2026-02-30')).toBe('not a calendar day')
    expect(dateError('0000-01-01')).toBe('not a calendar day')
    expect(dateError('26-02-01')).toBe('use YYYY-MM-DD')
  })
})

describe('refresh (f)', () => {
  it('refreshes with the current values', async () => {
    const { context, service } = setup()
    const block = await runRefresh(context)
    expect(service.refresh).toHaveBeenCalledOnce()
    expect(service.refresh.mock.calls[0]?.[0]?.params).toBeUndefined()
    expect(block).toMatchObject({ status: 'ok', title: 'Refreshed acme/app-testdata v1' })
  })

  it('offers seed again with the same values after a failure', async () => {
    const t = setup()
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: column "x" does not exist. The data is unchanged.', {
      details: { phase: 'refresh' },
    }))
    const done = runRefresh(t.context)
    await t.until('◆  Seed again instead?')
    expect(t.plain()).toContain('✗  Refresh failed: column "x" does not exist')
    expect(t.plain()).toContain('│  Seeds v1 again\n│  Changes since the seed are lost\n│  Your data is kept as @pre-seed\n')
    expect(t.plain()).not.toContain('\n   next\n')
    await t.press('\r')
    await t.until('Replace the database?')
    await t.press('y')
    expect(await done).toMatchObject({ status: 'ok', title: 'Seeded acme/app-testdata v1' })
    expect(t.service.run.mock.calls[0]?.[0]).toMatchObject({ params: {}, keepFullParams: true })
    expect(t.service.run.mock.calls[0]?.[0]?.expectVersion).toBe('v1')
  })

  it('offers no seed again after a refresh that was applied before a later step failed', async () => {
    const t = setup()
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'The refresh was applied, but the seed state could not be saved: disk full', {
      details: { phase: 'refresh-state', applied: true },
    }))
    expect(await runRefresh(t.context)).toBeNull()
    expect(t.plain()).toContain('The refresh was applied, but the seed state could not be saved: disk full')
    expect(t.plain()).not.toContain('Seed again instead?')
    expect(t.service.run).not.toHaveBeenCalled()
  })

  it('offers no seed again when the release SQL no longer fits the schema `after` changed, and points to a newer release', async () => {
    const t = setup()
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_SCHEMA_CHANGED', 'Seed refresh failed: column "value" does not exist. The data is unchanged. The release is older than your migrations: `after` changed the schema the release\'s SQL expects. Use a newer release.', {
      details: { phase: 'refresh' },
    }))
    expect(await runRefresh(t.context)).toBeNull()
    expect(t.plain()).toContain('Refresh failed: column "value" does not exist')
    expect(t.plain()).toContain('seed a newer release that matches your migrations')
    expect(t.plain()).not.toContain('Seed again instead?')
    expect(t.service.run).not.toHaveBeenCalled()
  })

  it('memory server: the fallback promises no recovery snapshot', async () => {
    const t = setup({ ...SUMMARY, memory: true })
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: boom', {
      details: { phase: 'refresh' },
    }))
    const done = runRefresh(t.context)
    await t.until('◆  Seed again instead?')
    expect(t.plain()).toContain('│  Changes since the seed are lost\n│  The current data is lost (memory server)\n')
    expect(t.plain()).not.toContain('@pre-seed')
    t.input.press('\u001B')
    await done
  })

  it('an unversioned seed falls back without pinning a version', async () => {
    const t = setup({ ...SUMMARY, version: '' })
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: boom', {
      details: { phase: 'refresh' },
    }))
    const done = runRefresh(t.context)
    await t.until('◆  Seed again instead?')
    // A local folder resolves again: no cached release is promised.
    expect(t.plain()).toContain('│  Seeds the source again\n')
    await t.press('\r')
    await t.until('Replace the database?')
    await t.press('y')
    await done
    expect(t.service.run.mock.calls[0]?.[0]).not.toHaveProperty('expectVersion')
  })

  it('titles a failed fallback seed as a seed failure', async () => {
    const t = setup()
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: boom', {
      details: { phase: 'refresh' },
    }))
    t.service.run.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed after command timed out after 1s: pnpm', {
      details: { phase: 'after' },
    }))
    const done = runRefresh(t.context)
    await t.until('◆  Seed again instead?')
    await t.press('\r')
    const block = await done
    expect(block).toMatchObject({ status: 'error', title: 'Seed failed: after command timed out after 1s: pnpm' })
  })

  it('esc on the fallback is "◇ Seed cancelled" like other selects', async () => {
    const t = setup()
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: boom', {
      details: { phase: 'refresh' },
    }))
    const done = runRefresh(t.context)
    await t.until('◆  Seed again instead?')
    t.input.press('\u001B')
    expect(await done).toEqual({ status: 'neutral', title: 'Seed cancelled', details: [] })
    expect(t.service.run).not.toHaveBeenCalled()
  })
})

describe('refresh with other values (d)', () => {
  it('asks one typed field per param, shows the changes and refreshes', async () => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    expect(t.plain()).toContain('│  current: 2026-12-08')
    expect(t.plain()).toContain('Monday of the target week')
    await fill(t, {
      date: '\u00152026-12-15',
      enabled: 'n',
      count: '7',
      label: '-',
    })
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('demo.target_date  2026-12-08 → 2026-12-15')
    expect(t.plain()).toContain('demo.enabled      true → false')
    expect(t.plain()).toContain('demo.count        5 → 7')
    expect(t.plain()).toContain('demo.label        default (unchanged)')
    await t.press('\r')
    expect(await done).toMatchObject({ status: 'ok' })
    expect(t.service.checkRefreshParams).toHaveBeenCalledWith({
      'demo.target_date': '2026-12-15',
      'demo.enabled': false,
      'demo.count': 7,
      'demo.label': null,
    })
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({
      'demo.target_date': '2026-12-15',
      'demo.enabled': false,
      'demo.count': 7,
      'demo.label': null,
    })
  })

  it('starts the date empty with the current value as placeholder and validates it inline', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    expect(t.plain()).toContain('│  Enter keeps 2026-12-08 · - default · Esc cancel')
    await t.press('2026-12-32\r')
    await t.until('not a calendar day')
    await t.press('\b\b15\r')
    await fillAfterDate(t)
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('demo.target_date  2026-12-08 → 2026-12-15')
    await t.press('\r')
    await done
  })

  it('an emptied date keeps the current value', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    await t.press('\u0015\r')
    await fillAfterDate(t)
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('no changes: refresh with the current values')
    await t.press('\r')
    await done
  })

  it('rejects a date in another format', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    await t.press('\u001509/12/2026\r')
    await t.until('use YYYY-MM-DD')
    await t.press('\u00152026-12-09\r')
    await fillAfterDate(t)
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('demo.target_date  2026-12-08 → 2026-12-09')
    await t.press('\r')
    await done
  })

  it('sends a typed or picked current value as an override, so it stays when the default changes', async () => {
    const t = setup()
    t.service.refreshPreview.mockResolvedValueOnce({
      'demo.target_date': '2026-12-08',
      'demo.enabled': true,
      'demo.count': 5,
      'demo.label': 'x',
    })
    const done = runRefreshWithValues(t.context)
    await fill(t, { date: '2026-12-08', enabled: 'y', count: '5' })
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('demo.target_date  2026-12-08 (unchanged)')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.target_date': '2026-12-08', 'demo.enabled': true, 'demo.count': 5 })
  })

  it('keeps untouched values out of the params', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await fill(t)
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('no changes: refresh with the current values')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toBeUndefined()
  })

  it('keeps params at their default when Enter leaves them untouched', async () => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    const t = setup()
    t.service.refreshPreview.mockResolvedValueOnce({
      'demo.target_date': null,
      'demo.enabled': null,
      'demo.count': 5,
      'demo.label': null,
    })
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    expect(t.plain()).toContain('│  current: default')
    await t.press('\r')
    await t.until('◆  demo.enabled')
    await t.press('\r')
    await t.until('◆  demo.count')
    await t.press('6')
    await t.press('\r')
    await t.until('◆  demo.label')
    await t.press('-')
    await t.press('\r')
    await t.until('◆  Refresh now?')
    await t.press('\r')
    await done
    // An explicit `-` is sent: the null may be a config null that suppresses a manifest default.
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.count': 6, 'demo.label': null })
  })

  it('boolean: Default resets one field, Keep keeps it', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    await t.press('\r')
    await t.until('◆  demo.enabled')
    expect(t.plain()).toContain('● k  Keep     true')
    expect(t.plain()).toContain('○ d  Default')
    await t.press('d')
    await t.until('◆  demo.count')
    await t.press('\r')
    await t.until('◆  demo.label')
    await t.press('\r')
    await t.until('◆  Refresh now?')
    expect(t.plain()).toContain('demo.enabled  true → default')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.enabled': null })
  })

  it('a typed - is the default even when the current value is a literal -', async () => {
    const t = setup()
    t.service.refreshPreview.mockResolvedValueOnce({
      'demo.target_date': '2026-12-08',
      'demo.enabled': true,
      'demo.count': 5,
      'demo.label': '-',
    })
    const done = runRefreshWithValues(t.context)
    await fill(t, { label: '-' })
    await t.until('◆  Refresh now?')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.label': null })
  })

  it('an untouched literal - keeps it', async () => {
    const t = setup()
    t.service.refreshPreview.mockResolvedValueOnce({
      'demo.target_date': '2026-12-08',
      'demo.enabled': true,
      'demo.count': 5,
      'demo.label': '-',
    })
    const done = runRefreshWithValues(t.context)
    await fill(t)
    await t.until('◆  Refresh now?')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toBeUndefined()
  })

  it('- resets a pending config value although the last seed used the default', async () => {
    const t = setup()
    t.service.refreshPreview.mockResolvedValueOnce({
      'demo.target_date': '2026-12-08',
      'demo.enabled': true,
      'demo.count': 5,
      'demo.label': 'from config',
    })
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    await fill(t, { label: '-' })
    expect(t.plain()).toContain('current: from config')
    await t.until('◆  Refresh now?')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.label': null })
  })

  it('an unset date shows today only as an example and takes today when typed', async () => {
    vi.stubEnv('TZ', 'UTC')
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date('2026-12-09T12:00:00.000Z'),
    })
    try {
      const t = setup()
      t.service.refreshPreview.mockResolvedValueOnce({
        'demo.target_date': null,
        'demo.enabled': true,
        'demo.count': 5,
        'demo.label': null,
      })
      const done = runRefreshWithValues(t.context)
      await t.until('◆  demo.target_date')
      expect(t.plain()).toContain('YYYY-MM-DD, e.g. 2026-12-09')
      expect(t.plain()).toContain('Enter keeps the default · - default · Esc cancel')
      await t.press('2026-12-09')
      await t.press('\r')
      await fillAfterDate(t)
      await t.until('◆  Refresh now?')
      await t.press('\r')
      await done
      expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.target_date': '2026-12-09' })
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('sends text answers verbatim: surrounding spaces, emoji and whitespace-only', async () => {
    for (const answer of [' a ', '🌱 seed', '   ']) {
      const t = setup()
      const done = runRefreshWithValues(t.context)
      await fill(t, { label: answer })
      await t.until('◆  Refresh now?')
      await t.press('\r')
      await done
      expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.label': answer })
    }
  })

  it('names the field of each issue, pads the change summary and hints key=value', async () => {
    const t = setup()
    t.service.checkRefreshParams.mockResolvedValueOnce([
      { path: 'demo.count', message: 'must be at least 1' },
    ])
    const done = runRefreshWithValues(t.context)
    await fill(t, { enabled: 'n', count: '0', label: 'x' })
    await t.until('demo.count: must be at least 1')
    await t.until('◆  demo.count', 2)
    await t.press('\u007F3')
    await t.press('\r')
    await t.until('◆  Refresh now?')
    expect(t.plain()).toMatch(/demo\.enabled {2}true → false/)
    expect(t.plain()).toMatch(/demo\.count {4}5 → 3/)
    expect(t.plain()).toMatch(/demo\.label {4}default → x/)
    t.service.refresh.mockRejectedValueOnce(new SidegresError('SEED_FAILED', 'Seed refresh failed: boom', {
      details: { phase: 'refresh' },
    }))
    await t.press('\r')
    await t.until('◆  Seed again instead?')
    // The hint wraps at the terminal width.
    expect(t.plain().replace(/ *\n│ +/g, ' ')).toContain('with demo.enabled=false demo.count=3 demo.label=x')
    t.input.press('\u001B')
    await done
  })

  it('rejects a non-number and re-asks only fields with issues', async () => {
    const t = setup()
    t.service.checkRefreshParams
      .mockResolvedValueOnce([
        { path: 'demo.count', message: 'demo.count: must be at most 10' },
      ])
    const done = runRefreshWithValues(t.context)
    await fill(t, { count: '99' })
    await t.until('demo.count: must be at most 10')
    await t.until('◆  demo.count', 2)
    await t.press('\u007F\u007F3')
    await t.press('\r')
    await t.until('◆  Refresh now?')
    expect(t.plain().split('◆  demo.target_date').length - 1).toBe(1)
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({ 'demo.count': 3 })
  })

  it('validates number input inline', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    await t.press('\r')
    await t.until('◆  demo.enabled')
    await t.press('y')
    await t.until('◆  demo.count')
    await t.press('abc')
    await t.press('\r')
    await t.until('must be a number')
    await t.press('\u0003')
    expect(await done).toMatchObject({ status: 'neutral', title: 'Refresh cancelled' })
  })

  it('cancels the whole form on Esc', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await t.until('◆  demo.target_date')
    t.input.press('\u001B')
    expect(await done).toMatchObject({ status: 'neutral', title: 'Refresh cancelled' })
    expect(t.service.refresh).not.toHaveBeenCalled()
  })

  it('resets every value to its default', async () => {
    const t = setup()
    const done = runRefreshWithValues(t.context)
    await fill(t)
    await t.until('◆  Refresh now?')
    await t.press('\u001B[B')
    await t.press('\r')
    await done
    expect(t.service.refresh.mock.calls[0]?.[0]?.params).toEqual({
      'demo.target_date': null,
      'demo.enabled': null,
      'demo.count': null,
      'demo.label': null,
    })
  })
})
