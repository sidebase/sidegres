/** Bytes all connections together may buffer for messages that have not fully arrived yet. */
export const FRAME_BUDGET_BYTES = 512 * 1024 ** 2

/**
 * Shared limit on the bytes buffered for unfinished messages. A connection over the limit stops reading until the
 * budget frees up, except the one whose unfinished message is the oldest: it always goes on, so one big message (up to
 * the 1 GiB message limit) still arrives while others are in flight, and there is no deadlock.
 */
export class FrameBudget {
  /** Insertion order: the oldest unfinished message first. */
  private readonly held = new Map<object, number>()
  private readonly waiting = new Map<object, () => void>()
  private readonly blockingListeners = new Map<object, () => void>()
  private total = 0

  readonly limit: number

  constructor(limit = FRAME_BUDGET_BYTES) {
    this.limit = limit
  }

  get usedBytes() {
    return this.total
  }

  /** Sets the bytes `holder` buffers for its unfinished message (0 = none). Returns whether it may keep reading. */
  update(holder: object, bytes: number): boolean {
    const before = this.held.get(holder) ?? 0
    if (bytes === 0)
      this.held.delete(holder)
    else
      this.held.set(holder, bytes)
    this.total += bytes - before
    if (bytes < before)
      this.wake()
    return this.mayRead(holder)
  }

  /** Calls `resume` once `holder` may read again. */
  wait(holder: object, resume: () => void) {
    this.waiting.set(holder, resume)
    this.wake()
    const oldest = this.held.keys().next().value
    if (oldest !== undefined && this.isBlocking(oldest))
      this.blockingListeners.get(oldest)?.()
  }

  /** `holder`'s unfinished message is the oldest, over the budget, and others wait behind it. */
  isBlocking(holder: object) {
    return this.total > this.limit && this.waiting.size > 0 && this.held.keys().next().value === holder
  }

  /** Calls `listener` whenever a connection starts waiting behind `holder`'s unfinished message. */
  onBlocking(holder: object, listener: () => void) {
    this.blockingListeners.set(holder, listener)
  }

  release(holder: object) {
    this.waiting.delete(holder)
    this.blockingListeners.delete(holder)
    this.update(holder, 0)
  }

  private mayRead(holder: object) {
    return this.total <= this.limit || !this.held.has(holder) || this.held.keys().next().value === holder
  }

  private wake() {
    for (const [holder, resume] of this.waiting) {
      if (this.mayRead(holder)) {
        this.waiting.delete(holder)
        resume()
      }
    }
  }
}
