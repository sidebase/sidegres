/** Timer handle that knows how to cancel itself. */
export interface TimerHandle {
  /** Lets the process exit while the timer is pending. */
  unref: () => void
  cancel: () => void
}

/** Time source and timers, injected so tests can use fake time. */
export interface Clock {
  now: () => number
  setTimeout: (callback: () => void, ms: number) => TimerHandle
  clearTimeout: (handle: TimerHandle) => void
}

export const systemClock: Clock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => {
    const timeout = setTimeout(callback, ms)
    return {
      unref: () => {
        timeout.unref()
      },
      cancel: () => clearTimeout(timeout),
    }
  },
  clearTimeout: handle => handle.cancel(),
}

export function resolveClock(partial: Partial<Clock>): Clock {
  return {
    now: partial.now ?? systemClock.now,
    setTimeout: partial.setTimeout ?? systemClock.setTimeout,
    clearTimeout: partial.clearTimeout ?? systemClock.clearTimeout,
  }
}
