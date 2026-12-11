import type { EngineExitKind } from './database/index.ts'

export interface RecoveryBudgetLimits {
  /** Reopens after real engine exits within `windowMs`. */
  maxPerWindow: number
  windowMs: number
  /** Reopens of any kind per process: each keeps the exited engine's memory. */
  maxTotal: number
}

/** `reopen`: counted, go ahead. `total`/`window`: that limit is used up, shut down. */
export type RecoveryVerdict = 'reopen' | 'total' | 'window'

export interface RecoveryBudget {
  take: (kind: EngineExitKind, now: number) => RecoveryVerdict
  /** Reopens so far. */
  readonly total: number
}

/**
 * Real engine exits close together mean a crash loop. A lost answer is one bad statement a client sent (it may retry):
 * its reopen counts only against `maxTotal`.
 */
export function createRecoveryBudget(limits: RecoveryBudgetLimits): RecoveryBudget {
  const recent: number[] = []
  let total = 0
  return {
    take(kind, now) {
      while (recent.length > 0 && now - (recent[0] ?? 0) > limits.windowMs) {
        recent.shift()
      }
      if (total >= limits.maxTotal) {
        return 'total'
      }
      if (kind === 'exit') {
        if (recent.length >= limits.maxPerWindow) {
          return 'window'
        }
        recent.push(now)
      }
      total++
      return 'reopen'
    },
    get total() {
      return total
    },
  }
}
