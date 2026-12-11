import type { Snapshot } from '../../../home/snapshots.ts'
import type { OperationOptions, TransferResult, TransferService } from '../../../transfer/index.ts'
import type { GuidedTransfer, ResultBlock } from '../result.ts'
import type { TuiSession } from '../ui.ts'
import { checkSnapshotName } from '../../../home/snapshots.ts'
import { localTimestamp } from '../../../transfer/files.ts'
import { formatBytes } from '../../ui/progress.ts'
import { formatTimestamp } from '../../ui/seed.ts'
import { errorResultBlock, neutralResultBlock, transferResultBlock } from '../result.ts'
import { isShutdown, keepsHint, withPhases } from './context.ts'

export type SnapshotActionTransfer = Pick<TransferService, 'snapshotSave' | 'snapshotSelections' | 'snapshotRestore'>

export interface SnapshotActionContext {
  session: TuiSession
  transfer: SnapshotActionTransfer
  signal: AbortSignal
  now: () => number
}

/** `snap-YYYYMMDD-HHMMSS` in local time. */
export function snapshotKeyName(now: number) {
  return `snap-${localTimestamp(now)}`
}

/** The `checkSnapshotName` message, or `undefined` when valid. */
export function snapshotNameError(name: string) {
  try {
    checkSnapshotName(name)
    return undefined
  }
  catch (error) {
    return error instanceof Error
      ? error.message
      : String(error)
  }
}

/** Newest first: label name, hint `origin · created · size`. */
export function restoreOptions(snapshots: readonly Snapshot[]) {
  return [...snapshots].reverse().map(snapshot => ({
    value: snapshot.name,
    label: snapshot.name,
    hint: snapshotHint(snapshot),
  }))
}

function snapshotHint(snapshot: Snapshot) {
  return `${snapshot.origin} · ${formatTimestamp(snapshot.createdAt)} · ${formatBytes(snapshot.sizeBytes)}`
}

async function operate(context: SnapshotActionContext, operation: GuidedTransfer, label: string, fn: (options: OperationOptions) => Promise<TransferResult>): Promise<ResultBlock> {
  const result = await withPhases(context.session, context.signal, (_phases, options) => fn(options))
  return transferResultBlock(operation, label, result)
}

/** Any throw (lookup, prompt, operation) ends in one error result block; shutdown in none. */
async function guarded(context: SnapshotActionContext, operation: string, fn: () => Promise<ResultBlock | null>): Promise<ResultBlock | null> {
  try {
    return await fn()
  }
  catch (error) {
    return isShutdown(error, context.signal)
      ? null
      : errorResultBlock(error, operation)
  }
}

function cancelled(context: SnapshotActionContext, title: string) {
  return context.signal.aborted
    ? null
    : neutralResultBlock(title)
}

/** Snapshot save: name (validated), overwrite check, save. `null`: shutdown. */
export function runSnapshotSave(context: SnapshotActionContext): Promise<ResultBlock | null> {
  return guarded(context, 'Snapshot', () => saveSnapshot(context))
}

async function saveSnapshot(context: SnapshotActionContext): Promise<ResultBlock | null> {
  const { session, transfer } = context
  const initial = snapshotKeyName(context.now())
  const input = await session.text({
    title: 'Snapshot name',
    defaultValue: initial,
    hint: keepsHint(initial),
    // Empty takes the default.
    validate: value => value.trim() === ''
      ? undefined
      : snapshotNameError(value.trim()),
  })
  if (input === null)
    return cancelled(context, 'Snapshot cancelled')
  const name = input.trim() === ''
    ? initial
    : input.trim()
  const existing = (await transfer.snapshotSelections()).find(entry => entry.snapshot.name === name)
  if (existing !== undefined) {
    const overwrite = await session.confirm({
      title: `Overwrite ${name}?`,
      details: ['The saved snapshot is replaced'],
      initialValue: false,
    })
    if (overwrite !== true)
      return cancelled(context, 'Snapshot cancelled')
  }
  return operate(context, 'snapshot.save', name, options => transfer.snapshotSave(name, {
    ...options,
    // Only the snapshot the overwrite was confirmed for.
    ...(existing === undefined
      ? {}
      : { force: true, expectedGeneration: existing.generation }),
  }))
}

/** Snapshot restore: pick a snapshot (latest preselected), confirm, restore. `null`: shutdown. */
export function runSnapshotRestore(context: SnapshotActionContext): Promise<ResultBlock | null> {
  return guarded(context, 'Restore', () => restoreSnapshot(context))
}

async function restoreSnapshot(context: SnapshotActionContext): Promise<ResultBlock | null> {
  const { session, transfer } = context
  const selections = await transfer.snapshotSelections()
  if (selections.length === 0)
    return cancelled(context, 'No snapshots to restore')
  const options = restoreOptions(selections.map(({ snapshot }) => snapshot))
  const name = await session.menu({
    title: 'Restore which snapshot?',
    options,
    initialValue: options[0]?.value,
    keys: 'numbers',
    escape: 'cancel',
  })
  if (name === null)
    return cancelled(context, 'Restore cancelled')
  const selection = selections.find(entry => entry.snapshot.name === name)
  const accepted = await session.confirm({
    title: `Restore ${name}?`,
    details: [
      ...(selection === undefined
        ? []
        : [
            snapshotHint(selection.snapshot),
          ]),
      'The current data is replaced',
      'Connected clients are disconnected',
    ],
    initialValue: false,
  })
  if (accepted !== true)
    return cancelled(context, 'Restore cancelled')
  // Guards against a re-save after picking.
  return operate(context, 'snapshot.restore', name, options => transfer.snapshotRestore(name, {
    ...options,
    ...(selection === undefined
      ? {}
      : { expectedGeneration: selection.generation }),
  }))
}
