import type { SeedConfirmInfo } from '../../../seed/SeedService.ts'
import type { ResultBlock } from '../result.ts'
import type { SeedActionContext } from './context.ts'
import { SidegresError } from '../../../errors.ts'
import { describeLiveData } from '../../../seed/consent.ts'
import { seedConfirmInfoSchema } from '../../../seed/schemas.ts'
import { escapeControl } from '../../ui/format.ts'
import { keptAs } from '../../ui/seed.ts'
import { neutralResultBlock, seedResultBlock } from '../result.ts'
import { withAfterPhases } from './context.ts'

function replaceNote(info: SeedConfirmInfo) {
  const target = info.version === ''
    ? escapeControl(info.label)
    : `${escapeControl(info.label)} ${escapeControl(info.version)}`
  return [
    `${describeLiveData(info)} → ${target}`,
    keptAs(info.memory).replace(/\.$/, ''),
    'Connected clients are disconnected',
  ]
}

type Attempt = { block: ResultBlock } | { late: SeedConfirmInfo }

async function attempt(context: SeedActionContext, params: Record<string, unknown> | undefined, version: string | undefined, confirmed: boolean): Promise<Attempt> {
  const { session, service } = context
  let asked = false
  try {
    const { result, afterShown } = await withAfterPhases(context, (options, phases) => service.run({
      ...options,
      prompt: false,
      ...(confirmed
        ? { confirm: true }
        : {}),
      // The values of a failed refresh: its params, with the non-refresh ones as seeded.
      ...(params === undefined
        ? {}
        : { params, keepFullParams: true }),
      ...(version === undefined || version === ''
        ? {}
        : { expectVersion: version }),
      ask: async (info) => {
        asked = true
        phases.pause()
        const accepted = await session.confirm({
          title: 'Replace the database?',
          details: replaceNote(info),
          initialValue: false,
        }) === true
        if (accepted)
          phases.resume()
        return accepted
      },
    }))
    return {
      block: seedResultBlock(result, { afterShown }),
    }
  }
  catch (error) {
    if (!(error instanceof SidegresError) || error.code !== 'SEED_DATA_PRESENT')
      throw error
    // Declined in `ask`, or refused before resolving: cancelled.
    const late = seedConfirmInfoSchema.safeParse(error.details)
    if (asked || confirmed || !late.success) {
      return {
        block: neutralResultBlock('Seed cancelled'),
      }
    }
    return { late: late.data }
  }
}

/** One seed run; the service asks mid-run (after resolving) when the database has data. `params`: a failed refresh's values; `version` pins the release. */
export async function runSeedAgain(context: SeedActionContext, params?: Record<string, unknown>, version?: string): Promise<ResultBlock> {
  const first = await attempt(context, params, version, false)
  if ('block' in first)
    return first.block
  // Data appeared while the seed was built: ask now, then build that release again.
  const accepted = await context.session.confirm({
    title: 'Replace the database?',
    details: replaceNote(first.late),
    initialValue: false,
  })
  if (accepted !== true)
    return neutralResultBlock('Seed cancelled')
  const second = await attempt(context, params, first.late.version, true)
  return 'block' in second
    ? second.block
    : neutralResultBlock('Seed cancelled')
}
