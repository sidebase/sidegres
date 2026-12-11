import type { SeedBannerInfo, StartConfirm } from '../../../src/cli/startSeed.ts'
import type { SeedResult, SeedState } from '../../../src/seed/index.ts'
import { Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createStartSeedUi, seedBannerInfo, seedBannerValue, startConfirm, startConfirmQuestion, startQuestion, startSeedResultBlock } from '../../../src/cli/startSeed.ts'
import { PASTE_OFF, PASTE_ON } from '../../../src/cli/ui/keys.ts'
import { SidegresError } from '../../../src/errors.ts'
import { silentLogger } from '../../../src/logger.ts'
import { notSeededStatus } from '../../../src/seed/SeedService.ts'
import { FakeTty, flush, screen, textSink } from '../../helpers/fakeTty.ts'
import { seedSummary } from '../../helpers/interactiveFakes.ts'

function hasControl(text: string) {
  return text.includes('\u001B') || text.includes('\r')
}

const idle = new AbortController().signal

const RESULT: SeedResult = {
  operation: 'seed',
  label: 'acme/app-testdata',
  version: 'v1',
  tableCount: 2,
  rowCount: 4,
  after: null,
  afterDurationMs: null,
  afterLines: 0,
  afterChangedSchema: false,
  verify: null,
  params: {},
  seedSnapshot: true,
  preSeedSnapshot: false,
  fromCache: false,
  durationMs: 10,
}

function banner(patch: Partial<SeedBannerInfo> = {}) {
  return seedBannerValue({
    label: 'acme/app-testdata',
    version: 'v1',
    startup: { action: 'none' },
    auto: 'refresh',
    stale: false,
    newerVersion: null,
    detached: false,
    ...patch,
  })
}

describe('seed banner info', () => {
  it('marks replaced data from the seed state', async () => {
    const definition = { label: 'acme/app-testdata', sourceId: 'dir:testdata' }
    const seeded: SeedState = {
      schemaVersion: 1,
      sourceId: definition.sourceId,
      label: definition.label,
      version: 'v1',
      manifestSha256: null,
      params: {},
      configParams: {},
      overrides: {},
      paramsHash: '',
      buildKey: null,
      seededAt: '2026-06-03T10:00:00.000Z',
      refreshedAt: null,
      files: { refresh: null, verify: null, manifest: null },
      stale: { query: null },
      afterDurationMs: null,
      live: false,
    }
    const server = {
      seedStartup: null,
      seed: {
        status: async () => ({
          ...notSeededStatus(definition),
          seeded,
        }),
        summary: async () => seedSummary({ detached: true }),
      },
    }
    const info = await seedBannerInfo(server, 'refresh', definition.label)
    expect(info.detached).toBe(true)
    expect(seedBannerValue(info)).toBe('acme/app-testdata (data replaced)')
    expect((await seedBannerInfo(server, 'refresh', definition.label, false)).detached).toBe(true)
  })

  it('reads later screens from the passive summary, never the status that may check staleness under the lock', async () => {
    const status = vi.fn(async () => notSeededStatus({ label: 'acme/app-testdata', sourceId: 'dir:testdata' }))
    const summary = vi.fn(async () => seedSummary({ version: 'v3', stale: true, newerVersion: 'v4' }))
    const info = await seedBannerInfo({
      seedStartup: null,
      seed: { status, summary },
    }, 'if-empty', 'acme/app-testdata', false)
    expect(status).not.toHaveBeenCalled()
    expect(summary).toHaveBeenCalledWith({ recheckStale: false })
    expect(seedBannerValue(info)).toBe('acme/app-testdata v3 · stale (auto off) · newer v4 available')
  })

  it('follows the live state after a startup seed (undo), and falls back to the startup result only when status fails', async () => {
    const definition = { label: 'acme/app-testdata', sourceId: 'dir:testdata' }
    const startup = { action: 'refreshed' as const, result: RESULT }
    const undone = {
      seedStartup: startup,
      seed: {
        status: async () => notSeededStatus(definition),
        summary: async () => seedSummary({ version: null }),
      },
    }
    expect(seedBannerValue(await seedBannerInfo(undone, 'refresh', definition.label))).toBe('acme/app-testdata · refreshed · not seeded')
    expect(seedBannerValue(await seedBannerInfo(undone, 'refresh', definition.label, false))).toBe('acme/app-testdata · not seeded')
    const failing = {
      seedStartup: startup,
      seed: {
        status: async () => {
          throw new Error('status unreadable')
        },
        summary: async () => {
          throw new Error('summary unreadable')
        },
      },
    }
    expect((await seedBannerInfo(failing, 'refresh', definition.label, false)).version).toBe(RESULT.version)
  })
})

describe('terminal controls in start output', () => {
  it('escapes label and version in the banner and the start question', () => {
    const forged = 'v1\u001B[2J\rforged'
    expect(hasControl(banner({ label: 'acme\u001B]0;x', version: forged }))).toBe(false)
    expect(hasControl(banner({ newerVersion: forged }))).toBe(false)
    expect(hasControl(startConfirm({
      label: 'acme',
      version: forged,
      tableCount: 1,
      rowCount: 1,
      memory: false,
    }).title)).toBe(false)
  })
})

describe('seed banner value', () => {
  it.each([
    {
      name: 'seeded',
      patch: {
        startup: { action: 'seeded', result: RESULT },
      },
      value: 'acme/app-testdata v1',
    },
    { name: 'current', patch: {}, value: 'acme/app-testdata v1' },
    {
      name: 'refreshed',
      patch: {
        startup: { action: 'refreshed', result: RESULT },
        stale: true,
      },
      value: 'acme/app-testdata v1 · refreshed',
    },
    {
      name: 'stale, auto off',
      patch: { auto: false, stale: true },
      value: 'acme/app-testdata v1 · stale (auto off)',
    },
    {
      name: 'stale, if-empty',
      patch: { auto: 'if-empty', stale: true },
      value: 'acme/app-testdata v1 · stale (auto off)',
    },
    {
      name: 'newer',
      patch: { newerVersion: 'v2' },
      value: 'acme/app-testdata v1 · newer v2 available',
    },
    {
      name: 'data replaced',
      patch: { detached: true, stale: null },
      value: 'acme/app-testdata (data replaced)',
    },
    {
      name: 'failed seed',
      patch: {
        version: null,
        startup: {
          action: 'failed',
          error: { code: 'SEED_SOURCE_UNAVAILABLE', message: 'x' },
          during: 'seed',
        },
      },
      value: 'acme/app-testdata · failed, see log',
    },
    {
      name: 'failed refresh',
      patch: {
        stale: true,
        startup: {
          action: 'failed',
          error: { code: 'SEED_FAILED', message: 'x' },
          during: 'refresh',
        },
      },
      value: 'acme/app-testdata v1 · refresh failed, see log',
    },
    {
      name: 'not seeded',
      patch: {
        version: null,
        startup: { action: 'skipped-not-empty' },
      },
      value: 'acme/app-testdata · not seeded',
    },
    {
      name: 'unversioned',
      patch: { version: '' },
      value: 'acme/app-testdata',
    },
  ] satisfies { name: string, patch: Partial<SeedBannerInfo>, value: string }[])('$name', ({ patch, value }) => {
    expect(banner(patch)).toBe(value)
  })
})

describe('start seed ui', () => {
  function ui(tty: boolean) {
    const output = textSink()
    const progress = textSink()
    const controller = new AbortController()
    const handOff = vi.fn(() => {
      // Hand-off happens before any seed output.
      expect(progress.chunks).toEqual([])
      expect(output.chunks).toEqual([])
    })
    const asked: StartConfirm[] = []
    let reply: (answer: boolean | null) => void = () => {}
    const confirm = vi.fn((question: StartConfirm, signal: AbortSignal) => new Promise<boolean | null>((resolve) => {
      asked.push(question)
      reply = resolve
      // Like the prompt: an abort closes it as cancelled.
      signal.addEventListener('abort', () => resolve(null), { once: true })
    }))
    const seedUi = createStartSeedUi({
      output,
      progress,
      tty,
      signal: controller.signal,
      handOff,
      confirm,
    })
    return {
      seedUi,
      confirm,
      asked,
      reply: (answer: boolean | null) => reply(answer),
      output,
      progress,
      controller,
      handOff,
    }
  }

  it('hands off once on the first progress event and prints progress lines until startup ends', () => {
    const { seedUi, progress, handOff } = ui(false)
    seedUi.onSeedProgress({ phase: 'resolve' })
    seedUi.onSeedProgress({ phase: 'apply', detail: 'data.sql' })
    seedUi.finish()
    seedUi.onSeedProgress({ phase: 'refresh' })
    expect(handOff).toHaveBeenCalledOnce()
    expect(progress.text).toBe('  resolving seed\n  applying SQL statements data.sql\n')
  })

  it('keeps a long progress line as one record without the spinner', () => {
    const progress = textSink()
    const seedUi = createStartSeedUi({
      output: textSink(),
      progress,
      tty: false,
      signal: new AbortController().signal,
      handOff: () => {},
      confirm: async () => false,
    })
    seedUi.onSeedProgress({ phase: 'apply', detail: '/srv/sidegres/example-project/data/samples/pg/fixture/structure.sql' })
    expect(progress.text).toBe('  applying SQL statements /srv/sidegres/example-project/data/samples/pg/fixture/structure.sql\n')
  })

  it('asks through the terminal prompt when one is given: <Verb> …? with the facts', async () => {
    const confirm = vi.fn(async (): Promise<boolean | null> => true)
    const seedUi = createStartSeedUi({
      output: textSink(),
      progress: textSink(),
      tty: true,
      signal: new AbortController().signal,
      handOff: () => {},
      confirm,
    })
    const info = {
      tableCount: 312,
      rowCount: 48_113,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }
    expect(await seedUi.seedConfirm?.(info, idle)).toBe(true)
    expect(confirm).toHaveBeenCalledWith(startConfirm(info), expect.any(AbortSignal))
    expect(startConfirm(info)).toEqual({
      title: 'Replace the database with acme/app-testdata v1?',
      details: ['It has 312 tables and 48,113 rows that did not come from a seed', 'Your data is kept as @pre-seed'],
    })
    confirm.mockResolvedValueOnce(null)
    expect(await seedUi.seedConfirm?.(info, idle)).toBe(false)
  })

  it('asks one [y/N] line without the frame, as the plain banner does', async () => {
    const input = new FakeTty()
    const output = textSink()
    const confirm = vi.fn(async (): Promise<boolean | null> => true)
    const seedUi = createStartSeedUi({
      output,
      progress: textSink(),
      tty: true,
      signal: new AbortController().signal,
      handOff: () => {},
      confirm,
      plainInput: input,
    })
    const info = {
      tableCount: 312,
      rowCount: 48_113,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }
    const answer = seedUi.seedConfirm?.(info, idle)
    await flush()
    expect(output.text).toBe('Database has 312 tables and 48,113 rows that did not come from a seed. Replace them with acme/app-testdata v1? Your data is kept as @pre-seed. [y/N] ')
    input.press('y\n')
    expect(await answer).toBe(true)
    const declined = seedUi.seedConfirm?.(info, idle)
    await flush()
    input.press('\n')
    expect(await declined).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(startConfirmQuestion({ ...info, memory: true })).toContain('The current data is lost (memory server). [y/N] ')
  })

  it('frames the question between spinner lines: │ opener, answered row, │, spinner; the bar and spinner go at finish', async () => {
    const chunks: string[] = []
    const sink = {
      write: (chunk: string) => chunks.push(chunk),
    }
    const spinner = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk))
        callback()
      },
    })
    const seedUi = createStartSeedUi({
      output: sink,
      progress: textSink(),
      tty: true,
      signal: new AbortController().signal,
      handOff: () => {},
      spinner,
      confirm: async () => {
        chunks.push('◇  Replace? › Yes\n')
        return true
      },
    })
    seedUi.onSeedProgress({ phase: 'resolve' })
    expect(await seedUi.seedConfirm?.({
      tableCount: 1,
      rowCount: 1,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }, idle)).toBe(true)
    expect(screen(chunks.join(''))).toMatch(/^│\n◇ {2}Replace\? › Yes\n│\n\S {2}Resolving seed$/)
    seedUi.finish()
    expect(screen(chunks.join(''))).toBe('│\n◇  Replace? › Yes')
  })

  it('draws one spinner line on a terminal instead of progress lines, holding logs until finish', () => {
    const chunks: string[] = []
    const spinner = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk))
        callback()
      },
    })
    const release = vi.fn()
    const progress = textSink()
    const seedUi = createStartSeedUi({
      output: textSink(),
      progress,
      tty: true,
      signal: new AbortController().signal,
      handOff: () => {},
      confirm: async () => false,
      spinner,
      holdLogs: () => release,
    })
    seedUi.onSeedProgress({ phase: 'resolve' })
    seedUi.onSeedProgress({ phase: 'after', done: 1, detail: 'pnpm prisma migrate deploy' })
    // No after lines arrive at startup: no after log, the spinner line says it.
    expect(screen(chunks.join(''))).toMatch(/^\S {2}Running after/)
    seedUi.onSeedProgress({ phase: 'swap' })
    expect(progress.text).toBe('')
    expect(screen(chunks.join(''))).toMatch(/^\S {2}Swapping data directory$/)
    seedUi.finish()
    expect(screen(chunks.join(''))).toBe('')
    expect(release).toHaveBeenCalledOnce()
  })

  it('ends a startup seed with the same result block as the menu', () => {
    const result: SeedResult = {
      operation: 'seed',
      label: 'acme/app-testdata',
      version: 'v1',
      tableCount: 3,
      rowCount: 12,
      after: 'pnpm',
      afterDurationMs: 2000,
      afterLines: 9,
      afterChangedSchema: false,
      verify: null,
      params: {},
      seedSnapshot: true,
      preSeedSnapshot: false,
      fromCache: false,
      durationMs: 2000,
    }
    const shell = { interactive: true }
    expect(startSeedResultBlock({ action: 'seeded', result }, shell)).toMatchObject({ status: 'ok', title: 'Seeded acme/app-testdata v1', durationMs: 2000 })
    // The after lines were not on screen: only their count.
    expect(startSeedResultBlock({ action: 'seeded', result }, shell)?.details).toContainEqual({ label: 'after', value: 'finished in 2s (9 lines)' })
    expect(startSeedResultBlock({
      action: 'failed',
      during: 'refresh',
      error: { code: 'SEED_FAILED', message: 'Seed refresh failed: boom\nmore' },
    }, shell)).toMatchObject({
      status: 'error',
      title: 'Refresh failed: Seed refresh failed: boom',
      details: [
        { label: 'code', value: 'SEED_FAILED' },
      ],
    })
    expect(startSeedResultBlock({ action: 'none' }, shell)).toBeNull()
    expect(startSeedResultBlock(null, shell)).toBeNull()
    // A refused question: cancelled like every other prompt, with the TUI way to seed later.
    const refused = { action: 'skipped-not-empty', message: 'seed skipped', refused: true } as const
    expect(startSeedResultBlock(refused, shell)).toEqual({
      status: 'neutral',
      title: 'Seed cancelled',
      details: [],
      hint: 'press t for the seed menu',
    })
    expect(startSeedResultBlock(refused, { interactive: false })?.hint).toBe('run sidegres seed run --yes to replace the data')
    expect(startSeedResultBlock({ action: 'skipped-not-empty', message: 'seed skipped' }, shell)).toBeNull()
    // A startup hint (data replaced outside the seed): a block before the banner, the TUI way instead of the CLI command.
    const detached = {
      action: 'hint',
      summary: 'seed skipped: the data was replaced outside the seed (import, snapshot restore or reset)',
      message: 'seed skipped: the data was replaced outside the seed (import, snapshot restore or reset); run sidegres seed or sidegres seed reset',
    } as const
    expect(startSeedResultBlock(detached, shell)).toEqual({
      status: 'neutral',
      title: 'Seed skipped: the data was replaced outside the seed (import, snapshot restore or reset)',
      details: [],
      hint: 'press t for the seed menu',
    })
    expect(startSeedResultBlock(detached, { interactive: false })?.hint).toBe('run sidegres seed or sidegres seed reset')
  })

  it('refuses without a terminal: no confirm callback', () => {
    expect(ui(false).seedUi.seedConfirm).toBeUndefined()
  })

  it('asks on a terminal after the hand-off, below a │ opener; Esc and No refuse', async () => {
    const { seedUi, output, handOff, asked, reply } = ui(true)
    const info = {
      tableCount: 312,
      rowCount: 48_113,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }
    const answer = seedUi.seedConfirm?.(info, idle)
    await flush()
    expect(handOff).toHaveBeenCalledOnce()
    expect(output.text).toBe('│\n')
    expect(asked).toEqual([
      startConfirm(info),
    ])
    reply(true)
    expect(await answer).toBe(true)
    for (const refusal of [false, null]) {
      const declined = seedUi.seedConfirm?.(info, idle)
      await flush()
      reply(refusal)
      expect(await declined).toBe(false)
    }
    expect(startConfirm({ ...info, version: '' }).title).toBe('Replace the database with acme/app-testdata?')
    expect(startConfirm({ ...info, memory: true }).details).toEqual(['It has 312 tables and 48,113 rows that did not come from a seed', 'The current data is lost (memory server)'])
  })

  it('a quit at the question (Ctrl+C, q: the prompt requests shutdown) ends startup with ABORTED', async () => {
    const { seedUi, controller, reply } = ui(true)
    const answer = seedUi.seedConfirm?.({
      tableCount: 1,
      rowCount: 1,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }, idle)
    await flush()
    // onQuit runs shutdown.request, which aborts the startup signal; the prompt returns null.
    controller.abort()
    reply(null)
    expect(await answer?.catch((caught: unknown) => caught)).toMatchObject({ code: 'ABORTED' })
  })

  it('refuses after finish() without asking: the key handler owns the terminal', async () => {
    const { seedUi, output, handOff, confirm } = ui(true)
    seedUi.finish()
    expect(await seedUi.seedConfirm?.({
      tableCount: 1,
      rowCount: 1,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }, idle)).toBe(false)
    expect(confirm).not.toHaveBeenCalled()
    expect(output.text).toBe('')
    expect(handOff).not.toHaveBeenCalled()
  })

  it('turns a shutdown during the question into ABORTED', async () => {
    const { seedUi, controller } = ui(true)
    const answer = seedUi.seedConfirm?.({
      tableCount: 1,
      rowCount: 1,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }, idle)
    await flush()
    controller.abort()
    const error = await answer?.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SidegresError)
    expect(error).toMatchObject({ code: 'ABORTED' })
  })

  it('stops the question when the seed operation is cancelled', async () => {
    const { seedUi } = ui(true)
    const operation = new AbortController()
    const answer = seedUi.seedConfirm?.({
      tableCount: 1,
      rowCount: 1,
      label: 'acme/app-testdata',
      version: 'v1',
      memory: false,
    }, operation.signal)
    await flush()
    operation.abort()
    const error = await answer?.catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: 'ABORTED' })
  })
})

describe('startup question on a terminal (start.ts wiring)', () => {
  const info = {
    tableCount: 1,
    rowCount: 2,
    label: 'acme/app-testdata',
    version: 'v1',
    memory: false,
  }

  function terminal() {
    const chunks: string[] = []
    const output = Object.assign(new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk))
        callback()
      },
    }), { columns: 80, rows: 30 })
    const input = new FakeTty()
    const controller = new AbortController()
    const quit = vi.fn(() => controller.abort())
    const continued: Array<() => void> = []
    const suspendProcess = vi.fn()
    const seedUi = createStartSeedUi({
      output: {
        write: (chunk: string) => output.write(chunk),
      },
      progress: textSink(),
      tty: true,
      signal: controller.signal,
      handOff: () => {},
      confirm: startQuestion({
        input,
        output,
        quit,
        logger: silentLogger,
        suspendProcess,
        onProcess: (_event, listener) => {
          continued.push(listener)
          return () => continued.splice(continued.indexOf(listener), 1)
        },
      }),
    })
    return {
      seedUi,
      input,
      quit,
      suspendProcess,
      /** SIGCONT: back in the foreground. */
      resume: () => [...continued].forEach(listener => listener()),
      screen: () => screen(chunks.join('')),
      raw: () => chunks.join(''),
      /** What start.ts prints after a refused question. */
      block: () => output.write('│\n◇  Seed cancelled\n'),
    }
  }

  it('ctrl+Z suspends the question; back in the foreground it is drawn again and answers', async () => {
    // Without a SIGTSTP listener readline would stop the test process itself.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      const t = terminal()
      const answer = t.seedUi.seedConfirm?.(info, idle)
      await flush()
      t.input.press('\u001A')
      await flush()
      expect(t.suspendProcess).toHaveBeenCalledOnce()
      expect(kill).not.toHaveBeenCalled()
      expect(t.input.rawModes.slice(-2)).toEqual([false, true])
      // The shell paused the input meanwhile; SIGCONT gets it reading again.
      t.input.pause()
      t.resume()
      await flush()
      expect(t.input.isPaused()).toBe(false)
      expect(t.screen().split('◆  Replace the database with acme/app-testdata v1?').length - 1).toBe(2)
      t.input.press('y')
      t.input.press('\r')
      expect(await answer).toBe(true)
    }
    finally {
      kill.mockRestore()
    }
  })

  it('ignores a pasted y: bracketed paste is on while it asks, and off again after', async () => {
    const t = terminal()
    const answer = t.seedUi.seedConfirm?.(info, idle)
    await flush()
    expect(t.raw()).toContain(PASTE_ON)
    t.input.press('\u001B[200~yes\r\u001B[201~')
    await flush()
    expect(t.screen()).toContain('◆  Replace the database with acme/app-testdata v1?')
    t.input.press('n')
    t.input.press('\r')
    expect(await answer).toBe(false)
    expect(t.raw().endsWith(PASTE_OFF)).toBe(true)
  })

  it.each([
    ['Esc', '\u001B'],
    ['No', 'n'],
  ])('%s: one │ above "◇ Seed cancelled"', async (_name, key) => {
    const t = terminal()
    const answer = t.seedUi.seedConfirm?.(info, idle)
    await flush()
    expect(t.screen()).toContain('◆  Replace the database with acme/app-testdata v1?')
    t.input.press(key)
    if (key === 'n')
      t.input.press('\r')
    expect(await answer).toBe(false)
    t.seedUi.finish()
    t.block()
    expect(t.screen()).toMatch(key === 'n'
      ? /^│\n◇ {2}Replace the database with acme\/app-testdata v1\? › No\n│\n◇ {2}Seed cancelled$/
      : /^│\n◇ {2}Seed cancelled$/)
  })

  it.each([
    ['Ctrl+C', '\u0003', 'interrupt'],
    ['q', 'q', 'quit'],
  ])('%s erases the question with its opener, prints the quit line and ends startup as ABORTED', async (_name, key, reason) => {
    const t = terminal()
    const answer = t.seedUi.seedConfirm?.(info, idle)
    await flush()
    t.input.press(key)
    expect(await answer?.catch((caught: unknown) => caught)).toMatchObject({ code: 'ABORTED' })
    expect(t.quit).toHaveBeenCalledExactlyOnceWith(reason)
    expect(t.screen()).toBe('■  Shutting down')
  })
})
