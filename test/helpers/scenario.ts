import type { PsqlRunner, StartScreen } from '../../src/cli/interactive.ts'
import type { BannerInfo } from '../../src/cli/ui/banner.ts'
import type { LogLevel } from '../../src/config/index.ts'
import type { StatusResult } from '../../src/index.ts'
import type { SeedRunOptions } from '../../src/seed/index.ts'
import { EventEmitter } from 'node:events'
import { vi } from 'vitest'
import { startInteractive } from '../../src/cli/interactive.ts'
import { frameRows, renderStartScreen } from '../../src/cli/ui/banner.ts'
import { renderStatusRows } from '../../src/cli/ui/info.ts'
import { createCliLogger } from '../../src/cli/ui/logger.ts'
import { MEMORY_DATA_DIR } from '../../src/defaults.ts'
import { SidegresError } from '../../src/errors.ts'
import { fakeProcess, FakeTty, flush } from './fakeTty.ts'
import { fakeSeed, fakeTransfer, SEED_RESULT, seedSummary, SHADOW, snapshot, statusResult, URL } from './interactiveFakes.ts'
import { Terminal } from './terminal.ts'

export const START = Date.parse('2026-12-09T10:00:00.000Z')
export const FOOTER = 'Enter actions · h help · q quit'

export interface Size {
  columns: number
  rows: number
}

const INFO: BannerInfo = {
  toolVersion: '0.1.0',
  pgVersion: '18.1',
  pgliteVersion: '0.5.17',
  port: 54599,
  hosts: ['127.0.0.1'],
  url: URL,
  shadowUrl: SHADOW,
  dataDir: MEMORY_DATA_DIR,
  extensions: ['pg_trgm'],
  synchronousCommit: false,
  borrowAfterMs: 0,
  lockTimeoutMs: 0,
  seed: 'acme/app-testdata v1',
}

/** One gated step of a fake service: resolves when the test opens it, rejects like the real services on abort. */
function gate() {
  let open = Promise.withResolvers<void>()
  return {
    wait: (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new SidegresError('ABORTED', 'The operation was aborted'))
      if (signal?.aborted === true)
        return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      void open.promise.then(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
    }),
    open() {
      open.resolve()
      open = Promise.withResolvers<void>()
    },
  }
}

/**
 * The interactive start like `start` wires it (framed start screen, live status, logger on the same terminal),
 * with fake timers and a fixed clock. Every write goes through a wrapping `Terminal` of the given size.
 */
export function createScenario(size: Size) {
  const terminal = new Terminal(size.columns, size.rows)
  const events = new EventEmitter()
  const output = {
    // A terminal: the keys turn bracketed paste on.
    isTTY: true,
    columns: size.columns,
    rows: size.rows,
    write(chunk: string) {
      terminal.write(chunk)
      return true
    },
    on: (event: 'resize', listener: () => void) => events.on(event, listener),
    off: (event: 'resize', listener: () => void) => events.off(event, listener),
  }
  const input = new FakeTty()
  const logger = createCliLogger({
    level: 'info',
    tty: true,
    noColor: true,
    stdout: output,
    stderr: output,
    columns: () => output.columns,
  })
  const connections: StatusResult['connections'] = []
  const status = async (): Promise<StatusResult> => ({
    ...statusResult,
    server: { ...statusResult.server, uptimeMs: Date.now() - START },
    connections: [...connections],
    seed: seedSummary(),
  })
  const seedGate = gate()
  let gateSeed = false
  const seed = fakeSeed()
  seed.run.mockImplementation(async (options?: SeedRunOptions) => {
    if (gateSeed) {
      options?.onProgress?.({ phase: 'Downloading acme/app-testdata v2', done: 1, total: 3 })
      await seedGate.wait(options?.signal)
      options?.onProgress?.({ phase: 'after', done: 0, detail: 'pnpm …' })
      for (let index = 1; index <= 3; index++)
        options?.onAfterLine?.(`Applying migration ${index}`, 'stdout')
      await seedGate.wait(options?.signal)
      options?.onAfterEnd?.(750)
    }
    return SEED_RESULT
  })
  const psqlGate = gate()
  // Like `runPsql`: killed on abort, and then `exited`.
  const psql = vi.fn<PsqlRunner>(async (_url, signal) => {
    await psqlGate.wait(signal).catch(() => {})
    return 'exited'
  })
  const transfer = fakeTransfer([
    snapshot('base', '2026-12-08T09:00:00.000Z'),
  ])
  const shutdown = {
    request: vi.fn(),
    ignoreInterrupts: vi.fn(() => () => {}),
    signal: new AbortController().signal,
  }
  const terminate = new AbortController()
  shutdown.signal = terminate.signal
  const proc = fakeProcess()

  async function statusRows() {
    return renderStatusRows(await status(), {
      now: Date.now(),
      columns: output.columns,
      color: false,
      debug: logger.level === 'debug',
    })
  }
  // Runs while a start screen renders (after its status is read), e.g. to log meanwhile.
  let whileRendering: (() => void) | undefined
  async function startScreen(after: boolean): Promise<StartScreen> {
    const rows = await statusRows()
    whileRendering?.()
    return {
      text: `${renderStartScreen(INFO, {
        cwd: '/work',
        color: false,
        after,
        status: rows,
        columns: output.columns,
      }).join('\n')}\n`,
      status: frameRows(rows, false),
    }
  }

  /** The screen after every step; `resized` marks the first frame after a resize (its rows reflowed). */
  const frames: Array<{ text: string, resized: boolean }> = []
  let resized = false
  const handle = {
    terminal,
    input,
    logger,
    transfer,
    seed,
    psql,
    shutdown,
    frames,
    size: output,
    screen: () => terminal.text(),
    /** Lets keypresses, promise chains and due timers run; `ms` moves the clock. */
    async settle(ms = 0) {
      for (let round = 0; round < 8; round++)
        await flush()
      await vi.advanceTimersByTimeAsync(ms)
      for (let round = 0; round < 8; round++)
        await flush()
      frames.push({
        text: terminal.text(),
        resized,
      })
      resized = false
    },
    async press(keys: string) {
      if (keys === '\u001B') {
        // readline tells a lone Esc apart after a real 50 ms timeout: hand over the decoded key instead.
        input.emit('keypress', keys, {
          sequence: keys,
          name: 'escape',
          ctrl: false,
          meta: false,
          shift: false,
        })
      }
      else {
        input.press(keys)
      }
      await handle.settle(0)
    },
    async paste(text: string) {
      input.press(`\u001B[200~${text}\u001B[201~`)
      await handle.settle(0)
    },
    async log(level: Exclude<LogLevel, 'silent'>, message: string) {
      logger[level](message)
      await handle.settle(0)
    },
    async burst(count: number) {
      for (let index = 0; index < count; index++)
        logger.info(`burst line ${index}`)
      await handle.settle(150)
    },
    async connect(applicationName: string) {
      connections.push({
        id: connections.length + 1,
        applicationName,
        database: 'main',
        transactionStatus: 'I',
        connectedAt: Date.now(),
        lastSql: '',
        isBorrowing: false,
      })
      logger.debug(`[#${connections.length}] connected · ${applicationName} · main`)
      await handle.settle(0)
    },
    async disconnect() {
      const gone = connections.pop()
      if (gone !== undefined)
        logger.debug(`[#${gone.id}] disconnected`)
      await handle.settle(0)
    },
    /** `settleMs` below the 300 ms settle time leaves the resize pending. */
    async resize(next: Partial<Size>, settleMs = 400) {
      output.columns = next.columns ?? output.columns
      output.rows = next.rows ?? output.rows
      terminal.resize(output.columns, output.rows)
      resized = true
      events.emit('resize')
      await handle.settle(settleMs)
    },
    async tick(ms = 1000) {
      await handle.settle(ms)
    },
    async signal() {
      logger.info('SIGTERM received, shutting down')
      terminate.abort()
      await handle.settle(0)
    },
    whileRendering(fn: (() => void) | undefined) {
      whileRendering = fn
    },
    gateSeed() {
      gateSeed = true
    },
    async openSeedGate() {
      seedGate.open()
      await handle.settle(200)
    },
    async closePsql() {
      psqlGate.open()
      await handle.settle(0)
    },
  }

  // As `start` does: the start screen first, then the shortcuts.
  return {
    handle,
    async start() {
      const shown = await startScreen(false)
      output.write(shown.text)
      const keys = startInteractive({
        server: {
          url: URL,
          shadowUrl: SHADOW,
          status,
          transfer,
        },
        seed,
        logger,
        shutdown,
        input,
        output,
        color: false,
        psql,
        now: () => Date.now(),
        // On the fake timers, like everything else here.
        clock: {
          now: () => Date.now(),
          setTimeout: (callback, ms) => {
            const timer = setTimeout(callback, ms)
            return {
              unref: () => {},
              cancel: () => clearTimeout(timer),
            }
          },
          clearTimeout: handle => handle.cancel(),
        },
        cwd: '/work',
        onProcess: proc.hook,
        suspendProcess: () => {},
        footerAt: 0,
        startScreen,
        screenAt: 0,
        shownScreen: shown,
        statusRows: async () => frameRows(await statusRows(), false),
        refreshMs: 1000,
      })
      await handle.settle(0)
      return keys
    },
  }
}

export type ScenarioHandle = ReturnType<typeof createScenario>['handle']
