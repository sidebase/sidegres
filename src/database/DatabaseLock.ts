import type { Logger } from '../logger.ts'
import type { Clock } from './clock.ts'
import { SidegresError } from '../errors.ts'
import { resolveClock } from './clock.ts'

export const LOCK_WARN_MS = 10_000
/** Threshold for further waiters once a transaction has been borrowed: it is known to wait for other connections. */
const REPEATED_BORROW_AFTER_MS = 50
/** Covers an owner that follows `BEGIN` with `SET TRANSACTION`; a single-thread client waiting on a Parse still goes on. */
export const METADATA_DELAY_MS = 200

export type InternalOwnerKind = 'wal-flush' | 'transfer' | 'reopen'
export type OwnerKind = 'connection' | InternalOwnerKind

/** What the lock needs to know about an owner. Internal owners neither borrow nor lend. */
export interface LockOwner {
  readonly id: number
  readonly kind: OwnerKind
  /** Start of the last statement, for diagnostics only. */
  readonly lastSql: string
  /** The last statement for log lines: literals redacted (`shortSql`); `lastSql` when not given. */
  readonly loggedSql?: string
  /** Called on the owner and its active borrower when the owner exceeds `lockTimeoutMs` while connections wait. */
  readonly lockTimedOut?: (heldMs: number, role?: 'borrower') => void
}

/**
 * `borrowed`: the connection does not own the database, it runs inside the owner's open transaction.
 * `metadata`: likewise, for one message that runs nothing (Parse, Describe or Close of a statement).
 */
export type LockMode = 'owned' | 'borrowed' | 'metadata'

/** What an owner idle in its transaction lets other connections run inside it. */
export interface Lending {
  /** Statements and transactions of a borrower, after `borrowAfterMs`. */
  transaction: boolean
  /**
   * Messages that run nothing, whatever `borrowAfterMs`: right away, or `delayed` by `METADATA_DELAY_MS` while the
   * transaction has no snapshot yet (the loan would take its first one, and `SET TRANSACTION ISOLATION LEVEL` fail).
   */
  metadata: boolean | 'delayed'
}

export interface DatabaseLockOptions {
  /** Wait this long before a query may run inside another connection's idle open transaction. `0` = never. */
  borrowAfterMs: number
  /** End a connection that holds the lock longer than this while other connections wait. `0` or unset = off. */
  lockTimeoutMs?: number
}

export interface DatabaseLockDeps extends Partial<Clock> {
  options: DatabaseLockOptions
  logger: Logger
}

export interface LockStatus {
  /** `#<id>` for a connection, the kind for an internal owner. */
  owner: string | null
  heldMs: number
  /** Waiting connections; internal owners are not counted. */
  waiting: number
  /** Kinds of internal owners waiting (e.g. a transfer blocked by an open transaction). */
  waitingInternal: InternalOwnerKind[]
}

interface Waiter {
  connection: LockOwner
  since: number
  mayBorrow: boolean
  metadataOnly: boolean
  resolve: (mode: LockMode) => void
}

function isInternalKind(kind: OwnerKind): kind is InternalOwnerKind {
  return kind !== 'connection'
}

export function lockWaitAborted() {
  return new SidegresError('ABORTED', 'Stopped waiting for the database lock: the operation was aborted')
}

/** `promise`, or `lockWaitAborted` once `signal` aborts. */
function untilAborted(promise: Promise<void>, signal: AbortSignal | undefined) {
  if (signal === undefined)
    return promise
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(lockWaitAborted())
    if (signal.aborted) {
      abort()
      return
    }
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    })
  })
}

function ownerName(owner: LockOwner) {
  return owner.kind === 'connection'
    ? `#${owner.id}`
    : owner.kind
}

/**
 * Serializes the connections of one PGlite instance, which has a single session.
 *
 * A connection owns the lock until its transaction ends. If the owner sits idle inside its transaction while others wait, it
 * most likely waits for one of them (app code querying on a second connection inside a transaction). Real Postgres runs that
 * query in parallel. PGlite cannot, so such a waiter may "borrow" the session and run inside the open transaction.
 */
export class DatabaseLock {
  private readonly options: DatabaseLockOptions
  private readonly logger: Logger
  private readonly clock: Clock
  private currentOwner: LockOwner | null = null
  private ownerSince = 0
  private ownerIdleInTransactionSince: number | null = null
  private ownerLending: Lending = { transaction: false, metadata: false }
  private metadataLoan = false
  private ownerWasBorrowed = false
  private borrower: LockOwner | null = null
  private borrowEnd: PromiseWithResolvers<void> | null = null
  private borrowTimer: ReturnType<Clock['setTimeout']> | null = null
  private timeoutTimer: ReturnType<Clock['setTimeout']> | null = null
  private closed = false
  private timedOutOwner: LockOwner | null = null
  private waiters: Waiter[] = []

  constructor(deps: DatabaseLockDeps) {
    this.options = deps.options
    this.logger = deps.logger
    this.clock = resolveClock(deps)
  }

  get owner() {
    return this.currentOwner
  }

  get borrowingEnabled() {
    return this.options.borrowAfterMs > 0
  }

  /** `signal`: while waiting, an abort removes the waiter and rejects with `ABORTED`. */
  async acquire(connection: LockOwner, options: { mayBorrow?: boolean, metadataOnly?: boolean, signal?: AbortSignal } = {}): Promise<LockMode> {
    if (options.signal?.aborted) {
      throw lockWaitAborted()
    }
    if (this.currentOwner === connection) {
      const idleSince = this.ownerIdleInTransactionSince
      this.markOwnerBusy()
      // A borrower is running inside this transaction: let it finish first. An abort leaves the loan alone.
      while (this.borrowEnd) {
        try {
          await untilAborted(this.borrowEnd.promise, options.signal)
        }
        catch (error) {
          this.ownerIdleInTransactionSince = idleSince
          this.scheduleBorrow()
          throw error
        }
      }
      return 'owned'
    }
    if (this.currentOwner === null) {
      this.setOwner(connection)
      return 'owned'
    }
    const signal = options.signal
    return new Promise((resolve, reject) => {
      // Aborted once the waiter is granted: detaches the abort listener.
      const granted = new AbortController()
      const waiter: Waiter = {
        connection,
        since: this.clock.now(),
        mayBorrow: (options.mayBorrow ?? false) && connection.kind === 'connection',
        metadataOnly: (options.metadataOnly ?? false) && connection.kind === 'connection',
        resolve: (mode) => {
          granted.abort()
          resolve(mode)
        },
      }
      signal?.addEventListener('abort', () => {
        this.removeWaiter(waiter)
        reject(lockWaitAborted())
      }, { once: true, signal: granted.signal })
      this.waiters.push(waiter)
      this.scheduleBorrow()
      this.scheduleTimeout()
    })
  }

  /** Hands the lock to the next waiting connection. */
  release(connection: LockOwner) {
    if (this.currentOwner !== connection) {
      return
    }
    const next = this.waiters.shift()
    this.setOwner(next?.connection ?? null)
    next?.resolve('owned')
  }

  /** The owner has an open transaction and nothing in flight: from now on it may be waiting for another connection. */
  markOwnerIdleInTransaction(lending: Lending = { transaction: true, metadata: true }) {
    this.ownerIdleInTransactionSince = this.clock.now()
    this.ownerLending = lending
    this.scheduleBorrow()
  }

  endBorrow(connection: LockOwner) {
    if (this.borrower !== connection) {
      return
    }
    this.borrower = null
    // A metadata loan says nothing about the owner waiting for others.
    if (!this.metadataLoan)
      this.ownerWasBorrowed = true
    this.metadataLoan = false
    const end = this.borrowEnd
    this.borrowEnd = null
    end?.resolve()
    this.scheduleBorrow()
  }

  /** `connection` waits for the lock. */
  isWaiting(connection: LockOwner) {
    return this.waiters.some(waiter => waiter.connection === connection)
  }

  /** Ends a loan whatever its borrower, e.g. after the engine exited and its connections were dropped. */
  endAnyBorrow() {
    if (this.borrower !== null) {
      this.endBorrow(this.borrower)
    }
  }

  /** Logs when one owner keeps the lock for long while connections wait: the app then looks like it hangs. */
  warnIfBlocked() {
    const heldMs = this.clock.now() - this.ownerSince
    const waiting = this.waitingConnections()
    if (this.currentOwner && waiting > 0 && heldMs > LOCK_WARN_MS) {
      this.logger.warn(`[${ownerName(this.currentOwner)}] holds the database for ${Math.round(heldMs / 1000)}s (open transaction or long query), ${waiting} connection(s) waiting`)
    }
  }

  /** Stops the borrow and timeout timers for good; called when the database closes. */
  close() {
    this.closed = true
    this.clearTimers()
  }

  status(): LockStatus {
    return {
      owner: this.currentOwner
        ? ownerName(this.currentOwner)
        : null,
      heldMs: this.currentOwner
        ? this.clock.now() - this.ownerSince
        : 0,
      waiting: this.waitingConnections(),
      waitingInternal: this.waiters.map(waiter => waiter.connection.kind).filter(isInternalKind),
    }
  }

  private removeWaiter(waiter: Waiter) {
    const before = this.waiters.length
    this.waiters = this.waiters.filter(candidate => candidate !== waiter)
    if (this.waiters.length !== before) {
      this.scheduleBorrow()
      this.scheduleTimeout()
    }
  }

  private clearTimers() {
    if (this.borrowTimer) {
      this.clock.clearTimeout(this.borrowTimer)
      this.borrowTimer = null
    }
    if (this.timeoutTimer) {
      this.clock.clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
  }

  private waitingConnections() {
    return this.waiters.filter(waiter => waiter.connection.kind === 'connection').length
  }

  private setOwner(connection: LockOwner | null) {
    this.currentOwner = connection
    this.timedOutOwner = null
    this.ownerSince = this.clock.now()
    this.ownerIdleInTransactionSince = null
    this.ownerWasBorrowed = false
    this.scheduleBorrow()
    this.scheduleTimeout()
  }

  private markOwnerBusy() {
    this.ownerIdleInTransactionSince = null
    this.scheduleBorrow()
  }

  /** Arms the lock timeout for the current owner, if it is a connection and others wait. */
  private scheduleTimeout() {
    if (this.timeoutTimer) {
      this.clock.clearTimeout(this.timeoutTimer)
      this.timeoutTimer = null
    }
    const timeoutMs = this.options.lockTimeoutMs ?? 0
    const owner = this.currentOwner
    if (this.closed || timeoutMs <= 0 || !owner || owner.kind !== 'connection' || this.timedOutOwner === owner || this.waitingConnections() === 0) {
      return
    }
    const dueIn = Math.max(0, this.ownerSince + timeoutMs - this.clock.now())
    this.timeoutTimer = this.clock.setTimeout(() => {
      this.timeoutTimer = null
      if (this.currentOwner !== owner || this.waitingConnections() === 0) {
        return
      }
      this.timedOutOwner = owner
      this.scheduleBorrow()
      const heldMs = this.clock.now() - this.ownerSince
      this.borrower?.lockTimedOut?.(heldMs, 'borrower')
      owner.lockTimedOut?.(heldMs)
    }, dueIn)
    this.timeoutTimer.unref()
  }

  /** Lets the first eligible waiter borrow now, or sets a timer for the moment it becomes due. Metadata loans go first, at once. */
  private scheduleBorrow() {
    if (this.borrowTimer) {
      this.clock.clearTimeout(this.borrowTimer)
      this.borrowTimer = null
    }
    const idleSince = this.ownerIdleInTransactionSince
    const owner = this.currentOwner
    if (!owner || this.borrower || idleSince === null || owner.kind !== 'connection' || this.timedOutOwner === owner || this.closed) {
      return
    }
    const now = this.clock.now()
    const metadata = this.ownerLending.metadata === false
      ? undefined
      : this.waiters.find(candidate => candidate.metadataOnly)
    const metadataDueIn = metadata !== undefined && this.ownerLending.metadata === 'delayed'
      ? idleSince + METADATA_DELAY_MS - now
      : 0
    if (metadata && metadataDueIn <= 0) {
      this.lend(metadata, 'metadata')
      return
    }
    const borrowAfterMs = this.options.borrowAfterMs
    const waiter = this.ownerLending.transaction && borrowAfterMs > 0
      ? this.waiters.find(candidate => candidate.mayBorrow)
      : undefined
    const threshold = this.ownerWasBorrowed
      ? Math.min(REPEATED_BORROW_AFTER_MS, borrowAfterMs)
      : borrowAfterMs
    const dueIn = waiter === undefined
      ? Infinity
      : Math.max(idleSince, waiter.since) + threshold - now
    if (waiter && dueIn <= 0) {
      this.lend(waiter, 'borrowed')
      return
    }
    const next = Math.min(dueIn, metadata === undefined
      ? Infinity
      : metadataDueIn)
    if (next !== Infinity) {
      this.borrowTimer = this.clock.setTimeout(() => this.scheduleBorrow(), next)
      this.borrowTimer.unref()
    }
  }

  private lend(waiter: Waiter, mode: 'borrowed' | 'metadata') {
    this.waiters = this.waiters.filter(candidate => candidate !== waiter)
    this.borrower = waiter.connection
    this.metadataLoan = mode === 'metadata'
    this.borrowEnd = Promise.withResolvers()
    waiter.resolve(mode)
  }
}
