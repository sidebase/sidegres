import type { Clock, TimerHandle } from '../../src/database/index.ts'

interface Scheduled {
  at: number
  callback: () => void
  handle: TimerHandle
}

/** Manual clock: timers fire only through `advance`. */
export class FakeClock implements Clock {
  private time = 0
  private scheduled: Scheduled[] = []

  get pending() {
    return this.scheduled.length
  }

  now = () => this.time

  setTimeout = (callback: () => void, ms: number): TimerHandle => {
    const handle: TimerHandle = {
      unref: () => {},
      cancel: () => this.clearTimeout(handle),
    }
    this.scheduled.push({ at: this.time + ms, callback, handle })
    return handle
  }

  clearTimeout = (handle: TimerHandle) => {
    this.scheduled = this.scheduled.filter(entry => entry.handle !== handle)
  }

  advance(ms: number) {
    const target = this.time + ms
    while (true) {
      const due = this.scheduled
        .filter(entry => entry.at <= target)
        .sort((a, b) => a.at - b.at)[0]
      if (!due)
        break
      this.scheduled = this.scheduled.filter(entry => entry !== due)
      this.time = due.at
      due.callback()
    }
    this.time = target
  }
}
