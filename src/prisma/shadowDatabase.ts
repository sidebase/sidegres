import type { Clock } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import { createPGlite, Database, resolveClock } from '../database/index.ts'
import { SidegresError } from '../errors.ts'

export { DEFAULT_SHADOW_DATABASE } from '../defaults.ts'

/** Each instance takes about 230 MB; one `prisma migrate dev` run holds one. */
export const MAX_SHADOW_INSTANCES = 2
/** How long a shadow connection waits for a free instance slot. */
export const SHADOW_QUEUE_TIMEOUT_MS = 30_000
export const SHADOW_LIMIT_ERROR_CODE = 'SHADOW_LIMIT'

export interface ShadowDatabaseOptions {
  /** Database name that gets a fresh in-memory instance per connection (Prisma's shadow database). `false` = off. */
  shadowDatabase: string | false
  /** Same extensions as the main database. */
  extensions: readonly string[]
  synchronousCommit: boolean
  borrowAfterMs: number
  /** Default `MAX_SHADOW_INSTANCES`. */
  maxInstances?: number
  /** Default `SHADOW_QUEUE_TIMEOUT_MS`. */
  queueTimeoutMs?: number
}

export interface ShadowDatabaseDeps extends Partial<Clock> {
  options: ShadowDatabaseOptions
  logger: Logger
}

export function isShadow(databaseName: string | undefined, options: Pick<ShadowDatabaseOptions, 'shadowDatabase'>) {
  return options.shadowDatabase !== false && databaseName === options.shadowDatabase
}

/** A fresh in-memory database owned by one connection; the caller closes it on disconnect. */
export async function createShadow(deps: ShadowDatabaseDeps) {
  const { options } = deps
  const instance = await createPGlite({ extensions: options.extensions, synchronousCommit: options.synchronousCommit })
  return new Database(instance, {
    ...deps,
    options: { borrowAfterMs: options.borrowAfterMs, backgroundTasks: false },
  })
}

/**
 * Shadow database handling of one server, injected into connections. At most `maxInstances` exist at a time; further
 * connections wait in line. Instances are never shared: each `prisma migrate dev` run resets its shadow database first.
 */
export class ShadowDatabases {
  private readonly deps: ShadowDatabaseDeps
  private readonly clock: Clock
  private readonly maxInstances: number
  private readonly queueTimeoutMs: number
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(deps: ShadowDatabaseDeps) {
    this.deps = deps
    this.clock = resolveClock(deps)
    this.maxInstances = deps.options.maxInstances ?? MAX_SHADOW_INSTANCES
    this.queueTimeoutMs = deps.options.queueTimeoutMs ?? SHADOW_QUEUE_TIMEOUT_MS
  }

  get name() {
    return this.deps.options.shadowDatabase
  }

  /** Instances that exist or are being created. */
  get activeCount() {
    return this.active
  }

  get waitingCount() {
    return this.waiters.length
  }

  isShadow(databaseName: string | undefined) {
    return isShadow(databaseName, this.deps.options)
  }

  /** Waits for a free slot, then creates an instance. Call `release()` after closing it. */
  async create(signal?: AbortSignal) {
    await this.acquire(signal)
    try {
      return await createShadow(this.deps)
    }
    catch (error) {
      this.release()
      throw error
    }
  }

  release() {
    const next = this.waiters.shift()
    if (next) {
      next()
    }
    else {
      this.active -= 1
    }
  }

  private acquire(signal: AbortSignal | undefined) {
    signal?.throwIfAborted()
    if (this.active < this.maxInstances) {
      this.active += 1
      return Promise.resolve()
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const { clock, waiters, maxInstances, queueTimeoutMs } = this
    const timer = clock.setTimeout(() => {
      leave()
      reject(new SidegresError(SHADOW_LIMIT_ERROR_CODE, `too many shadow databases in use: ${maxInstances} at a time, waited ${Math.round(queueTimeoutMs / 1000)} s for one to close`))
    }, queueTimeoutMs)
    // Leaves the line; a granted slot stays with this caller.
    function leave() {
      clock.clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      const index = waiters.indexOf(grant)
      if (index !== -1) {
        waiters.splice(index, 1)
      }
    }
    function grant() {
      leave()
      resolve()
    }
    function onAbort() {
      leave()
      reject(signal?.reason)
    }
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
    waiters.push(grant)
    return promise
  }
}
