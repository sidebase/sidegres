import type { CaptureState, TransferResult, TransferService } from '../../../transfer/index.ts'
import type { ResultBlock } from '../result.ts'
import type { TuiSession } from '../ui.ts'
import { defaultDeltaFile, localClockTime } from '../../../transfer/files.ts'
import { changeDetails, errorResultBlock, fileDetails, neutralResultBlock, statementDetails } from '../result.ts'
import { askOutputFile, isShutdown, withPhases } from './context.ts'

export interface CaptureActionContext {
  session: TuiSession
  transfer: Pick<TransferService, 'captureStatus' | 'captureStart' | 'captureStop'>
  signal: AbortSignal
  /** Relative delta file names resolve against it. */
  cwd: string
  now: () => number
  exists?: (path: string) => Promise<boolean>
}

function cancelled(context: CaptureActionContext, title: string) {
  return context.signal.aborted
    ? null
    : neutralResultBlock(title)
}

async function start(context: CaptureActionContext): Promise<ResultBlock | null> {
  const { session, transfer, signal } = context
  const accepted = await session.confirm({
    title: 'Start capture?',
    details: ['Records changes from now; press c again to write the delta file'],
    initialValue: false,
  })
  if (accepted !== true)
    return cancelled(context, 'Capture cancelled')
  // Starting saves the @capture baseline; its archive phases would read as "writing file".
  const state = await withPhases(session, signal, (phases, options) => transfer.captureStart({
    ...options,
    onProgress: progress => phases.progress(progress.phase === 'wait'
      ? 'wait'
      : 'starting capture'),
  }))
  return {
    status: 'ok',
    title: `Capture started at ${localClockTime(Date.parse(state.startedAt))}`,
    details: [],
  }
}

async function write(context: CaptureActionContext, state: CaptureState): Promise<ResultBlock | null> {
  const { session, transfer, signal } = context
  const since = localClockTime(Date.parse(state.startedAt))
  const choice = await session.menu({
    title: 'Capture is running',
    header: [`capturing since ${since}`],
    options: [
      { value: 'write', label: 'Write delta file', hint: 'write the changes and end the capture' },
      { value: 'keep', label: 'Keep capturing', hint: 'leave it running' },
    ],
    escape: 'cancel',
  })
  if (choice === 'keep')
    return cancelled(context, `Capture keeps running since ${since}`)
  if (choice === null)
    return cancelled(context, 'Capture cancelled')
  const initial = defaultDeltaFile(context.now())
  const target = await askOutputFile(session, {
    message: 'Delta file',
    initial,
    cwd: context.cwd,
    exists: context.exists,
  })
  if (target === null)
    return cancelled(context, 'Capture cancelled')
  try {
    const result = await withPhases(session, signal, (_phases, options) => transfer.captureStop({
      ...options,
      file: target.file,
      expectedStartedAt: state.startedAt,
      ...(target.force
        ? { force: true }
        : {}),
    }))
    return captureResultBlock(result)
  }
  catch (error) {
    if (isShutdown(error, signal))
      throw error
    const block = errorResultBlock(error, 'Capture')
    // A failed write keeps the baseline: say so, the user may think the capture is gone.
    const still = await transfer.captureStatus().catch(() => null)
    if (still !== null) {
      const since = localClockTime(Date.parse(still.startedAt))
      block.details.push({
        label: 'capture',
        value: still.startedAt === state.startedAt
          ? `still running since ${since}; press c to try again`
          : `a different capture is running (since ${since}); press c to try again`,
      })
    }
    return block
  }
}

/** The delta, not the whole database: file, statements, changed tables. */
export function captureResultBlock(result: TransferResult): ResultBlock {
  const details = [
    ...fileDetails(result),
    ...statementDetails(result),
    ...changeDetails(result.changes ?? []),
  ]
  return {
    status: 'ok',
    title: 'Capture written',
    durationMs: result.durationMs,
    details,
  }
}

/** Start a capture, or write its delta file. `null`: shutdown. */
export async function runCapture(context: CaptureActionContext): Promise<ResultBlock | null> {
  try {
    const state = await context.transfer.captureStatus()
    return state === null
      ? await start(context)
      : await write(context, state)
  }
  catch (error) {
    return isShutdown(error, context.signal)
      ? null
      : errorResultBlock(error, 'Capture')
  }
}
