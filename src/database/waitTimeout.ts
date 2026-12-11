/** Postgres time units (case-sensitive); a bare number is milliseconds (the unit of the timeout settings). */
const UNIT_MS: ReadonlyMap<string, number> = new Map([
  ['us', 0.001],
  ['ms', 1],
  ['s', 1000],
  ['min', 60_000],
  ['h', 3_600_000],
  ['d', 86_400_000],
])
const DURATION = /^(\d+(?:\.\d*)?|\.\d+)\s*([a-z]*)$/
/** Postgres's upper bound for the timeout settings (`INT_MAX` ms); larger timers fire at once in Node. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1

export type WaitTimeoutSetting = 'lock_timeout' | 'statement_timeout'

export interface WaitTimeout {
  setting: WaitTimeoutSetting
  ms: number
}

/** A Postgres duration setting (`500ms`, `1s`, `2min`, `250`) in whole ms; `null` for a value it cannot read. */
export function parseDurationMs(value: string): number | null {
  const match = DURATION.exec(value.trim())
  if (match === null)
    return null
  const [, amount = '', unit = ''] = match
  const factor = unit === ''
    ? 1
    : UNIT_MS.get(unit)
  if (factor === undefined)
    return null
  const ms = Math.round(Number(amount) * factor)
  return Number.isFinite(ms)
    ? ms
    : null
}

/** A timeout in ms; `null` when off (0) or unreadable. */
function timeoutMs(value: string | undefined) {
  const ms = value === undefined
    ? null
    : parseDurationMs(value)
  return ms === null || ms <= 0
    ? null
    : Math.min(ms, MAX_TIMEOUT_MS)
}

/** The timeout that ends a wait first; `lock_timeout` on a tie, as Postgres checks it first. `null`: wait forever. */
export function waitTimeout(lockTimeout: string | undefined, statementTimeout: string | undefined): WaitTimeout | null {
  const lock = timeoutMs(lockTimeout)
  const statement = timeoutMs(statementTimeout)
  if (statement !== null && (lock === null || statement < lock))
    return { setting: 'statement_timeout', ms: statement }
  if (lock !== null)
    return { setting: 'lock_timeout', ms: lock }
  return null
}
