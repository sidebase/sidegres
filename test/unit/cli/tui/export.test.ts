import type { ResultBlock } from '../../../../src/cli/tui/result.ts'
import type { ExportOptions, TransferResult } from '../../../../src/transfer/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { exportKeyFile, runExport } from '../../../../src/cli/tui/actions/export.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { SidegresError } from '../../../../src/errors.ts'
import { FakeTty, flush, screen, textSink } from '../../../helpers/fakeTty.ts'

const RESULT: TransferResult = {
  operation: 'export',
  file: '/work/out.sql',
  sizeBytes: 2048,
  format: 'sql',
  tableCount: 4,
  rowCount: 1200,
  durationMs: 1500,
}

beforeEach(() => {
  vi.stubEnv('CI', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(options: { existing?: string[], fail?: unknown } = {}) {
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
  const progressSeen: string[] = []
  const transfer = {
    export: vi.fn(async (exportOptions: ExportOptions): Promise<TransferResult> => {
      exportOptions.onProgress?.({ phase: 'dump', done: 1, total: 4 })
      progressSeen.push(screen(output.text))
      if (options.fail !== undefined)
        throw options.fail
      return { ...RESULT, file: exportOptions.file }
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
  const done = runExport({
    session,
    transfer,
    signal: controller.signal,
    cwd: '/work',
    now: () => 0,
    exists: async path => existing.has(path),
  }).then((block: ResultBlock | null) => {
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
  return {
    input,
    controller,
    transfer,
    done,
    plain,
    until,
    progressSeen,
  }
}

describe('runExport', () => {
  it('exports to the timestamp default and shows file, size, tables, rows and duration', async () => {
    const ctx = setup()
    await ctx.until('Export file')
    expect(ctx.plain()).toContain(exportKeyFile(0))
    ctx.input.press('\r')
    const block = await ctx.done
    expect(ctx.transfer.export).toHaveBeenCalledWith({
      file: `/work/${exportKeyFile(0)}`,
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
    expect(ctx.progressSeen[0]).toContain('Dumping SQL')
    expect(block).toMatchObject({
      status: 'ok',
      title: 'Exported',
      durationMs: 1500,
    })
    expect(ctx.plain()).toContain('✓  Exported in 1s')
    expect(ctx.plain()).toContain(`│  file    /work/${exportKeyFile(0)} (2.0 KB)`)
    expect(ctx.plain()).toMatch(/tables {2}4$/m)
    expect(ctx.plain()).toMatch(/rows {4}1,200$/m)
  })

  it('takes a typed name relative to the working directory', async () => {
    const ctx = setup()
    await ctx.until('Export file')
    // The field starts empty: the default is only a placeholder.
    ctx.input.press('dump/my.sql\r')
    await ctx.done
    expect(ctx.transfer.export).toHaveBeenCalledWith(expect.objectContaining({ file: '/work/dump/my.sql' }))
  })

  it('an empty name takes the default', async () => {
    const ctx = setup()
    await ctx.until('Export file')
    ctx.input.press('\r')
    await ctx.done
    expect(ctx.transfer.export).toHaveBeenCalledWith(expect.objectContaining({ file: `/work/${exportKeyFile(0)}` }))
    // The answered row shows the default, not a blank value.
    expect(ctx.plain()).toContain(`◇  Export file › ${exportKeyFile(0)}`)
  })

  it('esc cancels without exporting', async () => {
    const ctx = setup()
    await ctx.until('Export file')
    ctx.input.press('\u001B')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Export cancelled' })
    expect(ctx.transfer.export).not.toHaveBeenCalled()
  })

  it('asks before overwriting; no cancels', async () => {
    const ctx = setup({
      existing: [`/work/${exportKeyFile(0)}`],
    })
    await ctx.until('Export file')
    ctx.input.press('\r')
    await ctx.until('Overwrite')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Export cancelled' })
    expect(ctx.transfer.export).not.toHaveBeenCalled()
  })

  it('asks before overwriting; yes exports with force', async () => {
    const ctx = setup({
      existing: [`/work/${exportKeyFile(0)}`],
    })
    await ctx.until('Export file')
    ctx.input.press('\r')
    await ctx.until('Overwrite')
    ctx.input.press('y')
    await ctx.done
    expect(ctx.transfer.export).toHaveBeenCalledWith(expect.objectContaining({ force: true }))
  })

  it('shows a failed export as an error block', async () => {
    const ctx = setup({
      fail: new SidegresError('IO', 'disk full'),
    })
    await ctx.until('Export file')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'error', title: 'Export failed: disk full' })
  })
})
