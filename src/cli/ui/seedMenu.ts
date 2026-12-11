import type { StatusResult } from '../../index.ts'
import { escapeControl } from './format.ts'
import { formatTimestamp } from './seed.ts'

export type SeedSummary = NonNullable<StatusResult['seed']>

/** Menu keys in display order. */
export const SEED_MENU_KEYS = ['s', 'f', 'd', 'r', 'u', 'v'] as const
export type SeedMenuKey = typeof SEED_MENU_KEYS[number]

/** Choices that can run: not seeded yet → only `s`. */
function seedMenuChoices(seed: SeedSummary): SeedMenuKey[] {
  if (seed.seededAt === null)
    return ['s']
  const available: Record<SeedMenuKey, boolean> = {
    s: true,
    f: seed.canRefresh,
    d: seed.canRefresh && seed.refreshParams.length > 0,
    r: seed.canReset,
    u: seed.canUndo,
    v: seed.canVerify,
  }
  return SEED_MENU_KEYS.filter(key => available[key])
}

/** Why a choice is missing from `seedMenuChoices`; keys that can run have no reason. */
export function seedMenuReasons(seed: SeedSummary): Partial<Record<SeedMenuKey, string>> {
  const available = new Set(seedMenuChoices(seed))
  const notLive = seed.seededAt === null
    ? 'not seeded'
    : seed.detached === true
      ? 'data replaced since the seed'
      : seed.sourceChanged === true
        ? 'seed source changed'
        : null
  const refresh = seed.hasRefreshStep === false
    ? 'no refresh step in this seed'
    : notLive ?? 'seed again to refresh'
  const all: Record<SeedMenuKey, string> = {
    s: '',
    f: refresh,
    d: available.has('f')
      ? 'no refresh params'
      : refresh,
    r: notLive ?? 'no @seed snapshot',
    u: seed.memory === true
      ? 'memory server'
      : 'no @pre-seed',
    v: notLive ?? 'no verify step',
  }
  const reasons: Partial<Record<SeedMenuKey, string>> = {}
  for (const key of SEED_MENU_KEYS) {
    if (!available.has(key))
      reasons[key] = all[key]
  }
  return reasons
}

/** Label and seeded version; the version belongs to the old source once the source changed. */
export function seedSource(seed: Pick<SeedSummary, 'label' | 'version' | 'sourceChanged'>) {
  return seed.version === null || seed.version === '' || seed.sourceChanged === true
    ? escapeControl(seed.label)
    : `${escapeControl(seed.label)} ${escapeControl(seed.version)}`
}

/** Lines of the seed state note: source, state, staleness, newer version, startup error, running operation. */
export function seedStateLines(seed: SeedSummary): string[] {
  const lines = [
    seedSource(seed),
  ]
  if (seed.seededAt === null) {
    lines.push('not seeded')
  }
  else if (seed.detached === true) {
    lines.push('not seeded (data replaced)')
  }
  else if (seed.sourceChanged === true) {
    lines.push('source changed, seed again to switch')
  }
  else {
    lines.push(seed.refreshedAt === null
      ? `seeded ${formatTimestamp(seed.seededAt)}`
      : `refreshed ${formatTimestamp(seed.refreshedAt)}`)
    if (seed.stale !== null)
      lines.push(`stale ${seed.stale ? 'yes' : 'no'}`)
    else if (seed.hasStaleCheck === true)
      lines.push('stale unknown')
  }
  if (seed.newerVersion !== null)
    lines.push(`newer ${escapeControl(seed.newerVersion)} available`)
  if (seed.startupError !== null)
    lines.push(`failed at start: ${escapeControl(seed.startupError.code)}`)
  if (seed.running !== null)
    lines.push(`running: ${escapeControl(seed.running.phase)}`)
  return lines
}
