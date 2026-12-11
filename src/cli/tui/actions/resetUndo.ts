import type { ResultBlock } from '../result.ts'
import type { SeedActionContext } from './context.ts'
import { formatTimestamp } from '../../ui/seed.ts'
import { neutralResultBlock, seedResultBlock } from '../result.ts'
import { withAfterPhases, withPhases } from './context.ts'

/** Reset: back to `@seed` after a confirm (default No). */
export async function runReset(context: SeedActionContext): Promise<ResultBlock> {
  const { session, service, summary } = context
  const from = summary.seededAt === null
    ? ''
    : ` from ${formatTimestamp(summary.seededAt)}`
  const details = [
    `Back to @seed${from}`,
    'Changes since then are lost',
    'Connected clients are disconnected',
  ]
  if (await session.confirm({ title: 'Reset to @seed?', details, initialValue: false }) !== true)
    return neutralResultBlock('Reset cancelled')
  const { result, afterShown } = await withAfterPhases(context, options => service.reset(options))
  return seedResultBlock(result, { afterShown })
}

/** Undo: restore `@pre-seed` after a confirm (default No). */
export async function runUndo(context: SeedActionContext): Promise<ResultBlock> {
  const { session, service, signal } = context
  const details = [
    'Restore @pre-seed, the data from before the last seed',
    'The seed state is removed',
    'Connected clients are disconnected',
  ]
  if (await session.confirm({ title: 'Undo the last seed?', details, initialValue: false }) !== true)
    return neutralResultBlock('Undo cancelled')
  return seedResultBlock(await withPhases(session, signal, (_phases, options) => service.undo(options)))
}
