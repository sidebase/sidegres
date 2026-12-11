import type { SeedDefinition } from './define.ts'
import { adoptingErrors, SidegresError } from '../errors.ts'

/** Long enough for a large release download in `resolve`; a hook that never settles still fails in bounded time. */
export const DEFAULT_HOOK_TIMEOUT_MS = 30 * 60_000

export type SeedHook = 'resolve' | 'apply' | 'verify' | 'refresh' | 'isStale'

function duration(ms: number) {
  return ms < 10_000
    ? `${ms} ms`
    : `${Math.round(ms / 1000)} s`
}

/**
 * Runs a user hook with a deadline (`hookTimeoutMs`). The timer is ref'd on purpose: a hook whose promise never settles
 * must not let the event loop drain and the process exit silently with code 0. An abort ends the wait at once and clears
 * the timer, so a cancelled start does not linger until the deadline. `fn` gets the signal to hand to the hook: aborted
 * with the operation, and with the timeout error at the deadline, so a hook that honors it stops.
 */
export async function runHook<T>(definition: Pick<SeedDefinition, 'hookTimeoutMs'>, hook: SeedHook, signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const timeoutMs = definition.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS
  if (signal.aborted) {
    throw hookAborted(hook)
  }
  const { promise: ended, reject } = Promise.withResolvers<never>()
  const deadline = new AbortController()
  const hookSignal = AbortSignal.any([signal, deadline.signal])
  const timer = setTimeout(() => {
    const error = new SidegresError('SEED_HOOK_TIMEOUT', `The seed ${hook} hook did not finish within ${duration(timeoutMs)}; raise hookTimeoutMs in defineSeed if it needs longer`, {
      details: { hook, timeoutMs },
    })
    // Rejected first: a hook that rejects on abort must not win the race.
    reject(error)
    deadline.abort(error)
  }, timeoutMs)
  function onAbort() {
    clearTimeout(timer)
    reject(hookAborted(hook))
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([
      adoptingErrors(() => fn(hookSignal)),
      ended,
    ])
  }
  finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

function hookAborted(hook: SeedHook) {
  return new SidegresError('ABORTED', `The seed was aborted during its ${hook} hook`)
}
