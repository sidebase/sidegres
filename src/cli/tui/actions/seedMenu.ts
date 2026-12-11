import type { SeedMenuKey, SeedSummary } from '../../ui/seedMenu.ts'
import type { MenuOption } from '../prompts.ts'
import type { ResultBlock } from '../result.ts'
import type { TuiSession } from '../ui.ts'
import type { SeedActionContext, SeedActionService } from './context.ts'
import { formatTimestamp, paramPairs } from '../../ui/seed.ts'
import { SEED_MENU_KEYS, seedMenuReasons, seedStateLines } from '../../ui/seedMenu.ts'
import { errorResultBlock, neutralResultBlock } from '../result.ts'
import { isShutdown } from './context.ts'
import { runRefresh, runRefreshWithValues } from './refresh.ts'
import { runReset, runUndo } from './resetUndo.ts'
import { runSeedAgain } from './seedRun.ts'
import { runVerify } from './verify.ts'

export interface SeedMenuDeps {
  service: SeedActionService
  /** `StatusResult.seed`; `null` without a configured seed. */
  status: () => Promise<SeedSummary | null>
  signal: AbortSignal
  showAfterOutput?: () => boolean
  recordAfterLine?: (line: string) => void
}

const LABELS: Readonly<Record<SeedMenuKey, string>> = {
  s: 'Seed again',
  f: 'Refresh',
  d: 'Refresh with other values',
  r: 'Reset to @seed',
  u: 'Undo last seed',
  v: 'Verify',
}

const OPERATIONS: Readonly<Record<SeedMenuKey, string>> = {
  s: 'Seed',
  f: 'Refresh',
  d: 'Refresh',
  r: 'Reset',
  u: 'Undo',
  v: 'Verify',
}

/** Fits one line at 80 columns next to the longest label; the note above names the source. */
export const HINT_WIDTH = 45

function hints(summary: SeedSummary): Record<SeedMenuKey, string> {
  const values = paramPairs(Object.fromEntries(Object.entries(summary.params)
    .filter(([key]) => summary.refreshParams.includes(key))))
  const withValues = `re-apply with ${values}`
  return {
    s: summary.memory === true
      ? 'replace the data; current data is lost'
      : 'replace the data; current kept as @pre-seed',
    f: values !== '' && withValues.length <= HINT_WIDTH
      ? withValues
      : 're-apply with the current values',
    d: 'change values, then refresh',
    r: summary.seededAt === null
      ? 'back to the seeded state'
      : `back to the seeded state (${formatTimestamp(summary.seededAt)})`,
    u: 'restore the data from before the seed',
    v: 'run the seed checks on the current data',
  }
}

export function seedMenuOptions(summary: SeedSummary): MenuOption<SeedMenuKey>[] {
  const reasons = seedMenuReasons(summary)
  const available = hints(summary)
  return SEED_MENU_KEYS.map((key) => {
    const reason = reasons[key]
    return reason === undefined
      ? { value: key, label: LABELS[key], hint: available[key] }
      : {
          value: key,
          label: LABELS[key],
          hint: reason,
          disabled: true,
        }
  })
}

/** `null`: the action showed its outcome already. */
function runAction(key: SeedMenuKey, context: SeedActionContext): Promise<ResultBlock | null> {
  switch (key) {
    case 's':
      return runSeedAgain(context)
    case 'f':
      return runRefresh(context)
    case 'd':
      return runRefreshWithValues(context)
    case 'r':
      return runReset(context)
    case 'u':
      return runUndo(context)
    case 'v':
      return runVerify(context)
  }
}

export const SEED_MENU_TITLE = 'Seed menu'

/** The seed state as the menu header: the source, then the state on one line. */
export function seedMenuHeader(summary: SeedSummary): string[] {
  const [source = '', ...state] = seedStateLines(summary)
  return state.length === 0
    ? [source]
    : [
        source,
        state.join(' · '),
      ]
}

/** `again`: an action ran, open the menu again; `back`: Esc; `end`: the menu cannot open (no seed, status failed). */
export type SeedMenuRound = 'again' | 'back' | 'end'

/** One round of the seed menu: the menu, then the picked action and its result block. */
export async function runSeedMenuRound(session: TuiSession, deps: SeedMenuDeps, initial?: SeedMenuKey): Promise<{ round: SeedMenuRound, key?: SeedMenuKey }> {
  const { service, signal } = deps
  let summary: SeedSummary | null
  try {
    summary = await deps.status()
  }
  catch (error) {
    // Asking again would likely fail the same way: end the menu.
    if (!isShutdown(error, signal))
      session.result(errorResultBlock(error, 'Seed status'))
    return { round: 'end' }
  }
  if (summary === null) {
    session.result(neutralResultBlock('No seed configured'))
    return { round: 'end' }
  }
  const options = seedMenuOptions(summary)
  const key = await session.menu({
    title: SEED_MENU_TITLE,
    header: seedMenuHeader(summary),
    options,
    initialValue: options.find(option => option.value === initial && option.disabled !== true)?.value,
  })
  if (key === null || signal.aborted)
    return { round: 'back' }
  let block: ResultBlock | null
  try {
    block = await runAction(key, {
      session,
      service,
      summary,
      signal,
      ...(deps.showAfterOutput === undefined
        ? {}
        : { showAfterOutput: deps.showAfterOutput }),
      ...(deps.recordAfterLine === undefined
        ? {}
        : { recordAfterLine: deps.recordAfterLine }),
    })
  }
  catch (error) {
    if (isShutdown(error, signal))
      return { round: 'end' }
    block = errorResultBlock(error, OPERATIONS[key])
  }
  if (signal.aborted)
    return { round: 'end' }
  if (block !== null)
    session.result(block)
  return { round: 'again', key }
}
