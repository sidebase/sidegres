import type { SnapshotActionContext } from '../../../../src/cli/tui/actions/snapshot.ts'
import type { ResultBlock } from '../../../../src/cli/tui/result.ts'
import type { Snapshot } from '../../../../src/home/snapshots.ts'
import type { OperationOptions, SnapshotRestoreOptions, SnapshotSaveOptions, TransferResult } from '../../../../src/transfer/index.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { restoreOptions, runSnapshotRestore, runSnapshotSave, snapshotKeyName, snapshotNameError } from '../../../../src/cli/tui/actions/snapshot.ts'
import { createTuiSession } from '../../../../src/cli/tui/ui.ts'
import { createCliLogger } from '../../../../src/cli/ui/logger.ts'
import { SidegresError } from '../../../../src/errors.ts'
import { FakeTty, flush, screen, textSink, useKnownTerminal } from '../../../helpers/fakeTty.ts'

useKnownTerminal()

const GENERATION = '00000000-0000-4000-8000-000000000001'

const RESULT: TransferResult = {
  operation: 'snapshot.save',
  file: '/h/snapshots/x.tgz',
  sizeBytes: 2048,
  format: 'tgz',
  tableCount: 2,
  rowCount: 5,
  durationMs: 100,
}

function snapshot(name: string, createdAt: string): Snapshot {
  return {
    name,
    createdAt,
    pgMajor: '18',
    toolVersion: '0.1.0',
    sizeBytes: 2048,
    schemaFingerprint: `sha256:${'0'.repeat(64)}`,
    tableCount: 1,
    rowCount: 1,
    origin: 'manual',
  }
}

const SNAPSHOTS = [
  snapshot('old', '2026-01-01T00:00:00.000Z'),
  snapshot('new', '2026-02-01T00:00:00.000Z'),
]

beforeEach(() => {
  vi.stubEnv('CI', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(run: (context: SnapshotActionContext) => Promise<ResultBlock | null>, snapshots: Snapshot[] = SNAPSHOTS) {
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
    snapshotSave: vi.fn(async (_name: string, _options?: SnapshotSaveOptions) => RESULT),
    snapshotSelections: vi.fn(async () => snapshots.map((snapshot, index) => ({
      snapshot,
      generation: index === snapshots.length - 1
        ? GENERATION
        : `00000000-0000-4000-8000-00000000010${index}`,
    }))),
    snapshotRestore: vi.fn(async (_name: string, _options?: SnapshotRestoreOptions & OperationOptions) => ({ ...RESULT, operation: 'snapshot.restore' as const })),
  }
  const session = createTuiSession({
    input,
    output,
    logger,
    signal: controller.signal,
    onInterrupt: () => controller.abort(),
  })
  const done = run({
    session,
    transfer,
    signal: controller.signal,
    now: () => 0,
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
  async function clearAndType(text: string) {
    input.press('\b'.repeat(40))
    await flush()
    input.press(text)
    await flush()
  }
  return {
    input,
    controller,
    transfer,
    done,
    plain,
    until,
    clearAndType,
  }
}

describe('snapshotNameError', () => {
  it('accepts valid names and explains invalid or reserved ones', () => {
    expect(snapshotNameError('snap-1')).toBeUndefined()
    expect(snapshotNameError('bad name')).toMatch(/Invalid snapshot name/)
    expect(snapshotNameError('@seed')).toMatch(/reserved/)
  })
})

describe('restoreOptions', () => {
  it('lists newest first with origin, created and size', () => {
    const options = restoreOptions(SNAPSHOTS)
    expect(options.map(option => option.value)).toEqual(['new', 'old'])
    expect(options[0]?.hint).toMatch(/^manual · 2026-02-0\d \d\d:\d\d · 2\.0 KB$/)
  })
})

describe('runSnapshotSave', () => {
  it('saves under the timestamp default', async () => {
    const ctx = setup(runSnapshotSave)
    await ctx.until('Snapshot name')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'ok', title: `Snapshot saved ${snapshotKeyName(0)}` })
    expect(ctx.transfer.snapshotSave).toHaveBeenCalledWith(snapshotKeyName(0), {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
    })
  })

  it('an empty name takes the default', async () => {
    const ctx = setup(runSnapshotSave)
    await ctx.until('Snapshot name')
    await ctx.clearAndType('\r')
    await ctx.done
    expect(ctx.transfer.snapshotSave).toHaveBeenCalledWith(snapshotKeyName(0), expect.anything())
    expect(ctx.plain()).toContain(`◇  Snapshot name › ${snapshotKeyName(0)}`)
  })

  it('rejects an invalid name and keeps the prompt open', async () => {
    const ctx = setup(runSnapshotSave)
    await ctx.until('Snapshot name')
    await ctx.clearAndType('bad name\r')
    await ctx.until('Invalid snapshot name')
    expect(ctx.transfer.snapshotSave).not.toHaveBeenCalled()
    await ctx.clearAndType('good\r')
    await ctx.done
    expect(ctx.transfer.snapshotSave).toHaveBeenCalledWith('good', expect.anything())
  })

  it('asks before overwriting: yes saves with force, for the generation it asked about', async () => {
    const ctx = setup(runSnapshotSave)
    await ctx.until('Snapshot name')
    await ctx.clearAndType('old\r')
    await ctx.until('Overwrite old?')
    ctx.input.press('y')
    await ctx.done
    const generation = (await ctx.transfer.snapshotSelections()).find(entry => entry.snapshot.name === 'old')?.generation
    expect(generation).toBeDefined()
    expect(ctx.transfer.snapshotSave).toHaveBeenCalledWith('old', expect.objectContaining({ force: true, expectedGeneration: generation }))
  })

  it('asks before overwriting: no cancels', async () => {
    const ctx = setup(runSnapshotSave)
    await ctx.until('Snapshot name')
    await ctx.clearAndType('old\r')
    await ctx.until('Overwrite old?')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Snapshot cancelled' })
    expect(ctx.transfer.snapshotSave).not.toHaveBeenCalled()
  })
})

describe('lookup failures', () => {
  it('save: a failing snapshot list ends in an error block', async () => {
    const ctx = setup(runSnapshotSave)
    ctx.transfer.snapshotSelections.mockRejectedValueOnce(new SidegresError('IO', 'snapshots unreadable'))
    await ctx.until('Snapshot name')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'error', title: 'Snapshot failed: snapshots unreadable' })
    expect(ctx.plain()).toContain('✗  Snapshot failed: snapshots unreadable')
    expect(ctx.transfer.snapshotSave).not.toHaveBeenCalled()
  })

  it('restore: a failing lookup ends in an error block', async () => {
    const ctx = setup(async (context) => {
      context.transfer.snapshotSelections = async () => {
        throw new SidegresError('IO', 'meta unreadable')
      }
      return runSnapshotRestore(context)
    })
    expect(await ctx.done).toMatchObject({ status: 'error', title: 'Restore failed: meta unreadable' })
    expect(ctx.plain()).toContain('✗  Restore failed: meta unreadable')
  })

  it('no result block when the lookup fails because of a shutdown', async () => {
    const ctx = setup(async (context) => {
      context.transfer.snapshotSelections = async () => {
        await Promise.resolve()
        ctx.controller.abort()
        throw new SidegresError('ABORTED', 'aborted')
      }
      return runSnapshotRestore(context)
    })
    expect(await ctx.done).toBeNull()
  })
})

describe('runSnapshotRestore', () => {
  it('no snapshots: neutral result', async () => {
    const ctx = setup(runSnapshotRestore, [])
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'No snapshots to restore' })
  })

  it('restores the preselected latest with its generation after the note and a yes', async () => {
    const ctx = setup(runSnapshotRestore)
    await ctx.until('Restore which snapshot?')
    expect(ctx.plain().indexOf('new (manual')).toBeLessThan(ctx.plain().indexOf('old'))
    ctx.input.press('\r')
    await ctx.until('Connected clients are disconnected')
    ctx.input.press('y')
    expect(await ctx.done).toMatchObject({ status: 'ok', title: 'Snapshot restored new' })
    expect(ctx.transfer.snapshotRestore).toHaveBeenCalledWith('new', {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
      expectedGeneration: GENERATION,
    })
  })

  it('restores an older snapshot, picked by its number, with its own generation', async () => {
    const ctx = setup(runSnapshotRestore)
    await ctx.until('Restore which snapshot?')
    expect(ctx.plain()).toContain('↑↓ Enter · number · Esc cancel')
    ctx.input.press('2')
    await ctx.until('Restore old?')
    ctx.input.press('y')
    await ctx.done
    expect(ctx.transfer.snapshotRestore).toHaveBeenCalledWith('old', {
      signal: expect.any(AbortSignal),
      onProgress: expect.any(Function),
      expectedGeneration: '00000000-0000-4000-8000-000000000100',
    })
  })

  it('shows the hint (origin · created · size) on every row, @seed included', async () => {
    const ctx = setup(runSnapshotRestore, [
      {
        ...snapshot('@seed', '2025-12-01T00:00:00.000Z'),
        origin: 'seed',
      },
      ...SNAPSHOTS,
    ])
    await ctx.until('Restore which snapshot?')
    expect(ctx.plain()).toMatch(/○ 3 {2}@seed +seed · 2025-12-0\d \d\d:\d\d · 2\.0 KB/)
    expect(ctx.plain()).toMatch(/○ 2 {2}old +manual · /)
    ctx.input.press('\u001B')
    await ctx.done
  })

  it('esc in the list cancels', async () => {
    const ctx = setup(runSnapshotRestore)
    await ctx.until('Restore which snapshot?')
    ctx.input.press('\u001B')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Restore cancelled' })
    expect(ctx.plain()).not.toContain('Restore which snapshot? ›')
  })

  it('no at the confirm cancels', async () => {
    const ctx = setup(runSnapshotRestore)
    await ctx.until('Restore which snapshot?')
    ctx.input.press('\r')
    await ctx.until('Restore new?')
    ctx.input.press('\r')
    expect(await ctx.done).toMatchObject({ status: 'neutral', title: 'Restore cancelled' })
    expect(ctx.transfer.snapshotRestore).not.toHaveBeenCalled()
  })
})
