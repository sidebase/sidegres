import type { CaptureState, CaptureStopOptions, OperationOptions, TransferResult } from '../../../../src/transfer/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCapture } from '../../../../src/cli/tui/actions/capture.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { urlLines } from '../../../../src/cli/ui/banner.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { SidegresError } from '../../../../src/errors.ts'
import { defaultDeltaFile } from '../../../../src/transfer/files.ts'
import { FakeTty, flush, screen, textSink } from '../../../helpers/fakeTty.ts'

const STATE: CaptureState = { baseline: '@capture', startedAt: '2026-11-27T10:00:00.000Z' }

const RESULT: TransferResult = {
  operation: 'capture.stop',
  file: '/work/delta.sql',
  sizeBytes: 512,
  format: 'delta',
  tableCount: 1,
  rowCount: 3,
  statementCount: 3,
  changes: [
    {
      table: 'public.item',
      inserted: 1,
      updated: 2,
      deleted: 0,
    },
  ],
  durationMs: 50,
}

beforeEach(() => {
  vi.stubEnv('CI', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(options: { state?: CaptureState | null, existing?: string[], statusError?: Error, stopError?: (controller: AbortController) => Error } = {}) {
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
  const transfer = {
    captureStatus: vi.fn(async (): Promise<CaptureState | null> => {
      if (options.statusError !== undefined)
        throw options.statusError
      return options.state ?? null
    }),
    captureStart: vi.fn(async (startOptions?: OperationOptions) => {
      startOptions?.onProgress?.({ phase: 'write' })
      return STATE
    }),
    captureStop: vi.fn(async (stopOptions?: CaptureStopOptions) => {
      if (options.stopError !== undefined)
        throw options.stopError(controller)
      return { ...RESULT, file: stopOptions?.file ?? null }
    }),
  }
  const session = createTuiSession({
    input,
    output,
    logger,
    signal: controller.signal,
    onInterrupt: () => controller.abort(),
  })
  const existing = new Set(options.existing ?? [])
  const done = runCapture({
    session,
    transfer,
    signal: controller.signal,
    cwd: '/work',
    now: () => 0,
    exists: async path => existing.has(path),
  }).then((block) => {
    if (block !== null)
      session.result(block)
    session.dispose()
    return block
  })
  const plain = () => screen(output.text)
  async function until(text: string) {
    for (let round = 0; round < 500; round++) {
      if (plain().includes(text))
        return
      await flush()
    }
    throw new Error(`"${text}" not shown:\n${plain()}`)
  }
  return { input, transfer, done, plain, until }
}

describe('runCapture: not running', () => {
  it('confirms with the facts in the frame, starts and reports the start time', async () => {
    const ctx = setup()
    await ctx.until('Start capture?')
    expect(ctx.plain()).toContain('│  Records changes from now; press c again to write the delta file')
    ctx.input.press('y')
    expect(await ctx.done).toMatchObject({
      status: 'ok',
      title: expect.stringMatching(/^Capture started at \d\d:\d\d:\d\d$/),
    })
    expect(ctx.transfer.captureStart).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
    expect(ctx.plain()).not.toContain('Writing file')
  })

  it('no: nothing started', async () => {
    const ctx = setup()
    await ctx.until('Start capture?')
    expect(ctx.plain()).toContain('○ Yes / ● No')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Capture cancelled' })
    expect(ctx.transfer.captureStart).not.toHaveBeenCalled()
  })
})

describe('runCapture: running', () => {
  it('shows the state with one timestamp; k keeps capturing', async () => {
    const ctx = setup({ state: STATE })
    await ctx.until('◆  Capture is running')
    expect(ctx.plain()).toMatch(/│ {2}capturing since \d\d:\d\d:\d\d\n/)
    expect(ctx.plain()).toContain('│  ● w  Write delta file')
    expect(ctx.plain()).toContain('│  ○ k  Keep capturing')
    ctx.input.press('k')
    expect(await ctx.done).toMatchObject({
      status: 'neutral',
      title: expect.stringMatching(/^Capture keeps running since \d\d:\d\d:\d\d$/),
    })
    expect(ctx.transfer.captureStop).not.toHaveBeenCalled()
  })

  it('esc cancels', async () => {
    const ctx = setup({ state: STATE })
    await ctx.until('◆  Capture is running')
    ctx.input.press('\u001B')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Capture cancelled' })
  })

  it('writes the delta to the default file and shows the changes', async () => {
    const ctx = setup({ state: STATE })
    await ctx.until('◆  Capture is running')
    ctx.input.press('\r')
    await ctx.until('◆  Delta file')
    expect(ctx.plain()).toContain(defaultDeltaFile(0))
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'ok', title: 'Capture written' })
    expect(ctx.transfer.captureStop).toHaveBeenCalledWith({
      file: `/work/${defaultDeltaFile(0)}`,
      expectedStartedAt: STATE.startedAt,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
    expect(ctx.plain()).toContain('public.item  +1 ~2 -0')
    expect(ctx.plain()).toMatch(/statements {2}3$/m)
    expect(ctx.plain()).toMatch(/changes {5}1 table$/m)
    expect(ctx.plain()).not.toMatch(/rows|tables {2}/)
  })

  it('asks before overwriting the delta file', async () => {
    const ctx = setup({
      state: STATE,
      existing: [`/work/${defaultDeltaFile(0)}`],
    })
    await ctx.until('◆  Capture is running')
    ctx.input.press('\r')
    await ctx.until('◆  Delta file')
    ctx.input.press('\r')
    await ctx.until('Overwrite')
    ctx.input.press('y')
    await ctx.done
    expect(ctx.transfer.captureStop).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
  })
})

it('a failing status ends in an error block', async () => {
  const ctx = setup({
    statusError: new SidegresError('IO', 'capture state unreadable'),
  })
  expect(await ctx.done).toMatchObject({ status: 'error', title: 'Capture failed: capture state unreadable' })
})

describe('runCapture: failures', () => {
  async function writeDelta(ctx: ReturnType<typeof setup>) {
    await ctx.until('◆  Capture is running')
    ctx.input.press('\r')
    await ctx.until('◆  Delta file')
    ctx.input.press('\r')
    return ctx.done
  }

  it('a failing write ends in a Capture failed block', async () => {
    const ctx = setup({
      state: STATE,
      stopError: () => new SidegresError('IO', 'disk full'),
    })
    expect(await writeDelta(ctx)).toMatchObject({ status: 'error', title: 'Capture failed: disk full' })
    expect(ctx.plain()).toContain('✗  Capture failed: disk full')
    expect(ctx.plain()).toMatch(/capture +still running since \d\d:\d\d:\d\d; press c to try again/)
  })

  it('a capture replaced while the prompts were open is not stopped', async () => {
    const ctx = setup({
      state: STATE,
      stopError: () => new SidegresError('CAPTURE_NOT_ACTIVE', 'The capture started at 2026-11-27T10:00:00.000Z ended; another capture runs since 2026-11-27T11:00:00.000Z'),
    })
    ctx.transfer.captureStatus.mockResolvedValueOnce({ baseline: '@capture', startedAt: '2026-11-27T11:00:00.000Z' })
    expect(await writeDelta(ctx)).toMatchObject({
      status: 'error',
      title: expect.stringContaining('Capture failed: The capture started at'),
    })
    expect(ctx.transfer.captureStop).toHaveBeenCalledWith(expect.objectContaining({ expectedStartedAt: STATE.startedAt }))
    expect(ctx.plain()).toMatch(/capture +a different capture is running \(since \d\d:\d\d:\d\d\); press c to try again/)
  })

  it('a write aborted by a shutdown ends without a result block', async () => {
    const ctx = setup({
      state: STATE,
      stopError: (controller) => {
        controller.abort()
        return new SidegresError('ABORTED', 'aborted')
      },
    })
    expect(await writeDelta(ctx)).toBeNull()
    expect(ctx.plain()).not.toContain('Capture failed')
  })
})

describe('connection URLs', () => {
  it('lists the URLs, the shadow URL only when set', () => {
    expect(urlLines({ url: 'postgres://a', shadowUrl: null })).toEqual([
      ['DATABASE_URL', 'postgres://a'],
      ['DIRECT_DATABASE_URL', 'postgres://a'],
    ])
    expect(urlLines({ url: 'postgres://a', shadowUrl: 'postgres://s' })).toContainEqual(['SHADOW_DATABASE_URL', 'postgres://s'])
  })
})
