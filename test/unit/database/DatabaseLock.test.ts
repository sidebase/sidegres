import type { LockOwner } from '../../../src/database/index.ts'
import type { Logger } from '../../../src/logger.ts'
import { getEventListeners } from 'node:events'
import { describe, expect, it } from 'vitest'
import { DatabaseLock, LOCK_WARN_MS, METADATA_DELAY_MS } from '../../../src/database/index.ts'
import { FakeClock } from '../../helpers/FakeClock.ts'
import { flushMicrotasks, settle } from '../../helpers/settle.ts'

const BORROW_AFTER_MS = 1000
const REPEATED_BORROW_AFTER_MS = 50

function connection(id: number): LockOwner {
  return { id, kind: 'connection', lastSql: `statement of ${id}` }
}

function internal(kind: 'wal-flush' | 'transfer'): LockOwner {
  return { id: 0, kind, lastSql: kind }
}

function setup(borrowAfterMs = BORROW_AFTER_MS, lockTimeoutMs = 0) {
  const clock = new FakeClock()
  const warnings: string[] = []
  const noop = () => {}
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: (message: string) => {
      warnings.push(message)
    },
    error: noop,
  }
  const lock = new DatabaseLock({
    options: { borrowAfterMs, lockTimeoutMs },
    logger,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  return { clock, lock, warnings }
}

async function advance(clock: FakeClock, ms: number) {
  clock.advance(ms)
  await flushMicrotasks()
}

describe('databaseLock ownership', () => {
  it('has a single owner and makes everyone else wait', async () => {
    const { lock } = setup()
    const a = connection(1)
    const b = connection(2)
    expect(await lock.acquire(a)).toBe('owned')
    expect(lock.owner).toBe(a)
    const waiting = settle(lock.acquire(b))
    await flushMicrotasks()
    expect(waiting.done).toBe(false)
    expect(lock.status()).toMatchObject({ owner: '#1', waiting: 1, waitingInternal: [] })
  })

  it('grants the lock again to its owner at once', async () => {
    const { lock } = setup()
    const a = connection(1)
    await lock.acquire(a)
    expect(await lock.acquire(a)).toBe('owned')
  })

  it('hands the lock to waiters in FIFO order', async () => {
    const { lock } = setup()
    const owners = [1, 2, 3, 4].map(connection)
    const order: number[] = []
    const [first] = owners
    if (!first)
      throw new Error('no owner')
    await lock.acquire(first)
    for (const owner of owners.slice(1)) {
      void lock.acquire(owner).then(() => order.push(owner.id))
    }
    for (const owner of owners) {
      lock.release(owner)
      await flushMicrotasks()
    }
    expect(order).toEqual([2, 3, 4])
    expect(lock.owner).toBeNull()
  })

  it('ignores a release by a connection that does not own the lock', async () => {
    const { lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    const waiting = settle(lock.acquire(b))
    lock.release(b)
    await flushMicrotasks()
    expect(lock.owner).toBe(a)
    expect(waiting.done).toBe(false)
  })

  it('stays with an owner idle in its transaction until it releases on idle', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(b))
    await advance(clock, 60_000)
    expect(waiting.done).toBe(false)
    expect(lock.owner).toBe(a)
    lock.release(a)
    await flushMicrotasks()
    expect(waiting.value).toBe('owned')
  })
})

describe('databaseLock borrowing', () => {
  it('ends a loan whatever its borrower, and the owner gets the lock again', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS)
    expect(waiting.value).toBe('borrowed')
    const again = settle(lock.acquire(a))
    await flushMicrotasks()
    expect(again.done).toBe(false)
    lock.endAnyBorrow()
    await flushMicrotasks()
    expect(again.value).toBe('owned')
    lock.endAnyBorrow()
  })

  it('lends an idle open transaction after borrowAfterMs', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS - 1)
    expect(waiting.done).toBe(false)
    await advance(clock, 1)
    expect(waiting.value).toBe('borrowed')
    expect(lock.owner).toBe(a)
    expect(lock.status().waiting).toBe(0)
  })

  it('counts from the later of owner idle and waiter arrival', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    await advance(clock, 500)
    const waiting = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS - 1)
    expect(waiting.done).toBe(false)
    await advance(clock, 1)
    expect(waiting.value).toBe('borrowed')
  })

  it('restarts the countdown when the owner becomes busy again', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, 900)
    await lock.acquire(a)
    await advance(clock, 900)
    expect(waiting.done).toBe(false)
    lock.markOwnerIdleInTransaction()
    await advance(clock, BORROW_AFTER_MS - 1)
    expect(waiting.done).toBe(false)
    await advance(clock, 1)
    expect(waiting.value).toBe('borrowed')
  })

  it('never lends when borrowAfterMs is 0', async () => {
    const { clock, lock } = setup(0)
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, 60_000)
    expect(waiting.done).toBe(false)
    expect(clock.pending).toBe(0)
  })

  it('does not lend to a waiter that may not borrow, but to the next eligible one', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    await lock.acquire(a)
    const strict = settle(lock.acquire(connection(2)))
    lock.markOwnerIdleInTransaction()
    const eligible = settle(lock.acquire(connection(3), { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS)
    expect(strict.done).toBe(false)
    expect(eligible.value).toBe('borrowed')
  })

  it('lends to one borrower at a time', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const first = settle(lock.acquire(b, { mayBorrow: true }))
    const second = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS * 5)
    expect(first.value).toBe('borrowed')
    expect(second.done).toBe(false)
  })

  it('lends to later waiters after 50 ms once the transaction was borrowed', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const first = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS)
    expect(first.value).toBe('borrowed')
    lock.endBorrow(b)
    const second = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, REPEATED_BORROW_AFTER_MS - 1)
    expect(second.done).toBe(false)
    await advance(clock, 1)
    expect(second.value).toBe('borrowed')
  })

  it('lends at once to a waiter that already waited 50 ms when the previous borrow ends', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const first = settle(lock.acquire(b, { mayBorrow: true }))
    const second = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS)
    expect(first.value).toBe('borrowed')
    expect(second.done).toBe(false)
    lock.endBorrow(b)
    await flushMicrotasks()
    expect(second.value).toBe('borrowed')
  })

  it('uses borrowAfterMs for later waiters when it is below 50 ms', async () => {
    const { clock, lock } = setup(20)
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const first = settle(lock.acquire(b, { mayBorrow: true }))
    await advance(clock, 20)
    expect(first.value).toBe('borrowed')
    lock.endBorrow(b)
    const second = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, 19)
    expect(second.done).toBe(false)
    await advance(clock, 1)
    expect(second.value).toBe('borrowed')
  })

  it('uses the full threshold again for the next owner', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    const d = connection(4)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    void lock.acquire(b, { mayBorrow: true })
    await advance(clock, BORROW_AFTER_MS)
    lock.endBorrow(b)
    const next = settle(lock.acquire(c))
    lock.release(a)
    await flushMicrotasks()
    expect(next.value).toBe('owned')
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(d, { mayBorrow: true }))
    await advance(clock, REPEATED_BORROW_AFTER_MS)
    expect(waiting.done).toBe(false)
    await advance(clock, BORROW_AFTER_MS - REPEATED_BORROW_AFTER_MS)
    expect(waiting.value).toBe('borrowed')
  })

  it('returns control to the owner only when the borrow ends', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    void lock.acquire(b, { mayBorrow: true })
    await advance(clock, BORROW_AFTER_MS)
    const ownerBack = settle(lock.acquire(a))
    await flushMicrotasks()
    expect(ownerBack.done).toBe(false)
    lock.endBorrow(connection(3))
    await flushMicrotasks()
    expect(ownerBack.done).toBe(false)
    lock.endBorrow(b)
    await flushMicrotasks()
    expect(ownerBack.value).toBe('owned')
    expect(lock.owner).toBe(a)
  })

  it('stops the owner waiting for a loan to end on abort, and leaves the loan and lending alone', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    void lock.acquire(b, { mayBorrow: true })
    await advance(clock, BORROW_AFTER_MS)
    const timedOut = new AbortController()
    const ownerBack = lock.acquire(a, { signal: timedOut.signal })
    const state = settle(ownerBack.catch((error: unknown) => error))
    await flushMicrotasks()
    expect(state.done).toBe(false)
    timedOut.abort()
    await flushMicrotasks()
    expect(state.value).toMatchObject({ code: 'ABORTED' })
    expect(lock.owner).toBe(a)
    lock.endBorrow(b)
    const next = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, REPEATED_BORROW_AFTER_MS)
    expect(next.value).toBe('borrowed')
  })
})

describe('databaseLock internal owners', () => {
  it('never lends the transaction of an internal owner', async () => {
    const { clock, lock } = setup()
    const flusher = internal('wal-flush')
    await lock.acquire(flusher)
    lock.markOwnerIdleInTransaction()
    const waiting = settle(lock.acquire(connection(1), { mayBorrow: true }))
    await advance(clock, 60_000)
    expect(waiting.done).toBe(false)
    lock.release(flusher)
    await flushMicrotasks()
    expect(waiting.value).toBe('owned')
  })

  it('never lets an internal owner borrow', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const transfer = settle(lock.acquire(internal('transfer'), { mayBorrow: true }))
    await advance(clock, 60_000)
    expect(transfer.done).toBe(false)
  })

  it('does not count internal owners as waiting', async () => {
    const { clock, lock, warnings } = setup()
    const a = connection(1)
    await lock.acquire(a)
    void lock.acquire(internal('wal-flush'))
    void lock.acquire(internal('transfer'))
    await advance(clock, LOCK_WARN_MS + 1)
    expect(lock.status().waiting).toBe(0)
    lock.warnIfBlocked()
    expect(warnings).toEqual([])

    void lock.acquire(connection(2))
    lock.warnIfBlocked()
    expect(lock.status().waiting).toBe(1)
    expect(warnings).toEqual(['[#1] holds the database for 10s (open transaction or long query), 1 connection(s) waiting'])
  })

  it('names an internal owner by its kind in the long-hold warning', async () => {
    const { clock, lock, warnings } = setup()
    await lock.acquire(internal('transfer'))
    void lock.acquire(connection(1))
    await advance(clock, LOCK_WARN_MS)
    lock.warnIfBlocked()
    expect(warnings).toEqual([])
    await advance(clock, 1)
    lock.warnIfBlocked()
    expect(warnings).toEqual(['[transfer] holds the database for 10s (open transaction or long query), 1 connection(s) waiting'])
    expect(lock.status()).toEqual({
      owner: 'transfer',
      heldMs: LOCK_WARN_MS + 1,
      waiting: 1,
      waitingInternal: [],
    })
  })
})

const TIMEOUT_MS = 5000

function timedConnection(id: number) {
  const timeouts: number[] = []
  const owner: LockOwner = {
    id,
    kind: 'connection',
    lastSql: `statement of ${id}`,
    lockTimedOut: (heldMs) => {
      timeouts.push(heldMs)
    },
  }
  return { owner, timeouts }
}

describe('databaseLock lock timeout', () => {
  it('times out an owner that holds the lock too long while a connection waits', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const a = timedConnection(1)
    await lock.acquire(a.owner)
    void lock.acquire(connection(2))
    await advance(clock, TIMEOUT_MS - 1)
    expect(a.timeouts).toEqual([])
    await advance(clock, 1)
    expect(a.timeouts).toEqual([TIMEOUT_MS])
  })

  it('counts from the start of ownership, so a late waiter triggers it at once', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const a = timedConnection(1)
    await advance(clock, 100)
    await lock.acquire(a.owner)
    await advance(clock, TIMEOUT_MS * 2)
    expect(lock.status().heldMs).toBe(TIMEOUT_MS * 2)
    expect(a.timeouts).toEqual([])
    void lock.acquire(connection(2))
    await advance(clock, 0)
    expect(a.timeouts).toEqual([TIMEOUT_MS * 2])
  })

  it('does nothing while nobody waits, or only internal owners wait', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const a = timedConnection(1)
    await lock.acquire(a.owner)
    void lock.acquire(internal('wal-flush'))
    await advance(clock, TIMEOUT_MS * 10)
    expect(a.timeouts).toEqual([])
    expect(clock.pending).toBe(0)
  })

  it('fires only once per owner', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const a = timedConnection(1)
    await lock.acquire(a.owner)
    void lock.acquire(connection(2))
    await advance(clock, TIMEOUT_MS)
    void lock.acquire(connection(3))
    await advance(clock, TIMEOUT_MS * 10)
    expect(a.timeouts).toHaveLength(1)
  })

  it('starts over for the next owner and is cancelled by a release in time', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const a = timedConnection(1)
    const b = timedConnection(2)
    await lock.acquire(a.owner)
    const bOwns = settle(lock.acquire(b.owner))
    void lock.acquire(connection(3))
    await advance(clock, TIMEOUT_MS - 1)
    lock.release(a.owner)
    await flushMicrotasks()
    expect(bOwns.value).toBe('owned')
    await advance(clock, TIMEOUT_MS - 1)
    expect(a.timeouts).toEqual([])
    expect(b.timeouts).toEqual([])
    await advance(clock, 1)
    expect(a.timeouts).toEqual([])
    expect(b.timeouts).toEqual([TIMEOUT_MS])
  })

  it('never times out internal owners', async () => {
    const { clock, lock } = setup(0, TIMEOUT_MS)
    const timeouts: number[] = []
    const transfer: LockOwner = {
      id: 0,
      kind: 'transfer',
      lastSql: 'transfer',
      lockTimedOut: heldMs => timeouts.push(heldMs),
    }
    await lock.acquire(transfer)
    void lock.acquire(connection(1))
    await advance(clock, TIMEOUT_MS * 10)
    expect(timeouts).toEqual([])
  })

  it('fires while a borrow is in flight; the owner\'s cleanup waits for the borrow, then the next waiter owns', async () => {
    const { clock, lock } = setup(BORROW_AFTER_MS, TIMEOUT_MS)
    const steps: string[] = []
    const owner: LockOwner = {
      id: 1,
      kind: 'connection',
      lastSql: 'BEGIN',
      // Like ClientConnection.terminate: cleanup re-acquires (waits for a running borrow), rolls back, releases.
      lockTimedOut: () => {
        steps.push('timed out')
        void lock.acquire(owner).then(() => {
          steps.push('cleanup')
          lock.release(owner)
        })
      },
    }
    const borrower: LockOwner = {
      ...connection(2),
      lockTimedOut: (_, role) => steps.push(`timed out ${role}`),
    }
    const next = connection(3)
    await lock.acquire(owner)
    lock.markOwnerIdleInTransaction()
    const borrowed = settle(lock.acquire(borrower, { mayBorrow: true }))
    await advance(clock, BORROW_AFTER_MS)
    expect(borrowed.value).toBe('borrowed')
    const nextOwns = settle(lock.acquire(next, { mayBorrow: true }))

    await advance(clock, TIMEOUT_MS - BORROW_AFTER_MS)
    expect(steps).toEqual(['timed out borrower', 'timed out'])
    expect(lock.owner).toBe(owner)
    expect(nextOwns.done).toBe(false)

    lock.endBorrow(borrower)
    await flushMicrotasks()
    expect(steps).toEqual(['timed out borrower', 'timed out', 'cleanup'])
    expect(nextOwns.value).toBe('owned')
    expect(lock.owner).toBe(next)
  })

  it('is off by default', async () => {
    const { clock, lock } = setup()
    const a = timedConnection(1)
    await lock.acquire(a.owner)
    void lock.acquire(connection(2))
    await advance(clock, 3_600_000)
    expect(a.timeouts).toEqual([])
  })

  it('blocks new loans when an in-flight statement finishes after its owner times out', async () => {
    const { clock, lock } = setup(BORROW_AFTER_MS, TIMEOUT_MS)
    const { owner, timeouts } = timedConnection(1)
    await lock.acquire(owner)
    const next = settle(lock.acquire(connection(2), { mayBorrow: true }))
    await advance(clock, TIMEOUT_MS)
    expect(timeouts).toEqual([TIMEOUT_MS])

    lock.markOwnerIdleInTransaction()
    await advance(clock, BORROW_AFTER_MS)
    expect(next.done).toBe(false)
    lock.release(owner)
    await flushMicrotasks()
    expect(next.value).toBe('owned')
  })
})

describe('databaseLock close', () => {
  it('stops the borrow and timeout timers while an owner holds and connections wait', async () => {
    const { clock, lock } = setup(BORROW_AFTER_MS, 5000)
    const a = connection(1)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    void lock.acquire(connection(2), { mayBorrow: true })
    expect(clock.pending).toBe(2)
    lock.close()
    expect(clock.pending).toBe(0)
    void lock.acquire(connection(3), { mayBorrow: true })
    lock.markOwnerIdleInTransaction()
    expect(clock.pending).toBe(0)
  })
})

describe('databaseLock abort', () => {
  it('rejects at once for an already aborted signal', async () => {
    const { lock } = setup()
    await expect(lock.acquire(internal('transfer'), {
      signal: AbortSignal.abort(),
    })).rejects.toMatchObject({ code: 'ABORTED' })
    expect(lock.owner).toBeNull()
  })

  it('removes an aborted waiter; later waiters still get the lock in order', async () => {
    const { lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    const first = settle(lock.acquire(b))
    const controller = new AbortController()
    const aborted = lock.acquire(internal('transfer'), { signal: controller.signal })
    const last = settle(lock.acquire(c))
    await flushMicrotasks()
    expect(lock.status()).toMatchObject({
      waiting: 2,
      waitingInternal: ['transfer'],
    })
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ code: 'ABORTED' })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(lock.status()).toMatchObject({ waiting: 2, waitingInternal: [] })
    lock.release(a)
    await flushMicrotasks()
    expect(first.done).toBe(true)
    expect(last.done).toBe(false)
    expect(lock.owner).toBe(b)
    lock.release(b)
    await flushMicrotasks()
    expect(last.done).toBe(true)
    expect(lock.owner).toBe(c)
  })

  it('leaves no borrow or timeout timer behind for an aborted connection waiter', async () => {
    const { clock, lock } = setup(BORROW_AFTER_MS, TIMEOUT_MS)
    const a = timedConnection(1)
    await lock.acquire(a.owner)
    lock.markOwnerIdleInTransaction()
    const controller = new AbortController()
    const waiting = lock.acquire(connection(2), { mayBorrow: true, signal: controller.signal })
    expect(clock.pending).toBe(2)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ code: 'ABORTED' })
    expect(clock.pending).toBe(0)
    await advance(clock, TIMEOUT_MS * 10)
    expect(a.timeouts).toEqual([])
    expect(lock.owner).toBe(a.owner)
  })

  it('ignores an abort after the lock was granted', async () => {
    const { lock } = setup()
    const a = connection(1)
    await lock.acquire(a)
    const controller = new AbortController()
    const granted = lock.acquire(internal('transfer'), { signal: controller.signal })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
    lock.release(a)
    await expect(granted).resolves.toBe('owned')
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    controller.abort()
    expect(lock.status()).toMatchObject({ owner: 'transfer', waitingInternal: [] })
  })
})

describe('databaseLock metadata loans', () => {
  it('lends an idle open transaction at once for a metadata message, also with borrowing off', async () => {
    const { lock } = setup(0)
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction({ transaction: false, metadata: true })
    const waiting = settle(lock.acquire(b, { metadataOnly: true }))
    await flushMicrotasks()
    expect(waiting.value).toBe('metadata')
    expect(lock.owner).toBe(a)
  })

  it('lends a transaction without snapshot only after the owner was idle in it for METADATA_DELAY_MS', async () => {
    const { clock, lock } = setup(0)
    const a = connection(1)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction({ transaction: false, metadata: 'delayed' })
    const waiting = settle(lock.acquire(connection(2), { metadataOnly: true }))
    await advance(clock, METADATA_DELAY_MS - 1)
    expect(waiting.done).toBe(false)
    await advance(clock, 1)
    expect(waiting.value).toBe('metadata')
  })

  it('waits while the owner is busy and lends once it is idle in its transaction', async () => {
    const { lock } = setup(0)
    const a = connection(1)
    const b = connection(2)
    await lock.acquire(a)
    const waiting = settle(lock.acquire(b, { metadataOnly: true }))
    await flushMicrotasks()
    expect(waiting.done).toBe(false)
    lock.markOwnerIdleInTransaction({ transaction: false, metadata: true })
    await flushMicrotasks()
    expect(waiting.value).toBe('metadata')
  })

  it('does not lend when the owner lends no metadata, nor to a waiter that is no metadata message', async () => {
    const { clock, lock } = setup(0)
    const a = connection(1)
    await lock.acquire(a)
    const strict = settle(lock.acquire(connection(2)))
    lock.markOwnerIdleInTransaction({ transaction: false, metadata: false })
    const metadata = settle(lock.acquire(connection(3), { metadataOnly: true }))
    await advance(clock, 60_000)
    expect(strict.done).toBe(false)
    expect(metadata.done).toBe(false)
  })

  it('makes the owner wait for the loan, and keeps the full borrow threshold afterwards', async () => {
    const { clock, lock } = setup()
    const a = connection(1)
    const b = connection(2)
    const c = connection(3)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const metadata = settle(lock.acquire(b, { metadataOnly: true }))
    await flushMicrotasks()
    expect(metadata.value).toBe('metadata')
    const again = settle(lock.acquire(a))
    await flushMicrotasks()
    expect(again.done).toBe(false)
    lock.endBorrow(b)
    await flushMicrotasks()
    expect(again.value).toBe('owned')

    lock.markOwnerIdleInTransaction()
    const borrower = settle(lock.acquire(c, { mayBorrow: true }))
    await advance(clock, REPEATED_BORROW_AFTER_MS)
    expect(borrower.done).toBe(false)
    await advance(clock, BORROW_AFTER_MS - REPEATED_BORROW_AFTER_MS)
    expect(borrower.value).toBe('borrowed')
  })

  it('lends metadata before a statement loan becomes due', async () => {
    const { lock } = setup()
    const a = connection(1)
    await lock.acquire(a)
    lock.markOwnerIdleInTransaction()
    const statement = settle(lock.acquire(connection(2), { mayBorrow: true }))
    const metadata = settle(lock.acquire(connection(3), { metadataOnly: true }))
    await flushMicrotasks()
    expect(metadata.value).toBe('metadata')
    expect(statement.done).toBe(false)
  })
})
