import type { PGlite } from '@electric-sql/pglite'
import type { OperationContext } from '../transfer/TransferService.ts'
import type { SeedDb, SeedSqlOptions } from './define.ts'
import { SidegresError } from '../errors.ts'
import { applyLocalSettings, checkSettingNames, isTransactionBoundary } from '../transfer/sql/apply.ts'
import { readScript } from '../transfer/sql/ScriptReader.ts'

const STEP_SAVEPOINT = 'sidegres_seed_step'

/** Without settings or `readOnly`, `fn` runs as is; otherwise inside a transaction with local settings (read-only: rolled back). */
export async function inSeedTransaction<T>(pglite: PGlite, options: SeedSqlOptions, fn: () => Promise<T>): Promise<T> {
  const settings = options.settings ?? {}
  checkSettingNames(settings)
  const readOnly = options.readOnly === true
  if (Object.keys(settings).length === 0 && !readOnly)
    return fn()
  await pglite.exec(readOnly
    ? 'BEGIN READ ONLY'
    : 'BEGIN')
  try {
    await applyLocalSettings(pglite, settings)
    const result = await fn()
    await pglite.exec(readOnly
      ? 'ROLLBACK'
      : 'COMMIT')
    return result
  }
  catch (error) {
    await pglite.exec('ROLLBACK').catch(() => {})
    throw error
  }
}

/**
 * Inside a transaction the caller owns: `fn` runs behind a savepoint (a failed step can be caught without aborting the
 * transaction). Settings stay until the caller resets the session.
 */
export async function inSeedSavepoint<T>(pglite: PGlite, settings: SeedSqlOptions['settings'], fn: () => Promise<T>): Promise<T> {
  checkSettingNames(settings ?? {})
  await pglite.exec(`SAVEPOINT ${STEP_SAVEPOINT}`)
  try {
    await applyLocalSettings(pglite, settings ?? {})
    const result = await fn()
    await pglite.exec(`RELEASE SAVEPOINT ${STEP_SAVEPOINT}`)
    return result
  }
  catch (error) {
    await pglite.exec(`ROLLBACK TO SAVEPOINT ${STEP_SAVEPOINT}; RELEASE SAVEPOINT ${STEP_SAVEPOINT}`).catch(() => {})
    throw error
  }
}

export interface SerialQueue {
  <T>(fn: () => Promise<T>): Promise<T>
  /** Refuses later steps with `refused()` and resolves once every step already queued has settled. */
  close: (refused: () => Error) => Promise<void>
}

/** Runs each step alone, in call order: parallel hook calls must not share a transaction or session settings. */
export function serialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve()
  let refused: (() => Error) | null = null
  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (refused !== null)
      return Promise.reject(refused())
    const run = tail.then(fn)
    tail = run.catch(() => {})
    return run
  }
  return Object.assign(enqueue, {
    async close(error: () => Error) {
      refused = error
      await tail
    },
  })
}

export interface HookDbHandle {
  db: SeedDb
  /** Refuses later calls and waits for the ones already made. */
  close: () => Promise<void>
}

type Outcome<T> = { ok: true, value: T } | { ok: false, error: unknown }

function whenAborted(signal: AbortSignal) {
  let cleanup = () => {}
  const promise = new Promise<'aborted'>((resolve) => {
    if (signal.aborted) {
      resolve('aborted')
      return
    }
    const onAbort = () => resolve('aborted')
    signal.addEventListener('abort', onAbort, { once: true })
    cleanup = () => signal.removeEventListener('abort', onAbort)
  })
  return { promise, cleanup }
}

/**
 * Runs a hook with its own `SeedDb`; once the hook settles, its queued calls finish before this settles. With a
 * context, an abort stops waiting for a hook that ignores the signal: its later db calls are refused.
 */
export async function withHookDb<T>(create: () => HookDbHandle, fn: (db: SeedDb) => Promise<T>, context?: Pick<OperationContext, 'signal' | 'checkAborted'>): Promise<T> {
  const handle = create()
  const settled = fn(handle.db).then((value): Outcome<T> => ({ ok: true, value }), (error: unknown): Outcome<T> => ({ ok: false, error }))
  const abort = context === undefined
    ? null
    : whenAborted(context.signal)
  const outcome = abort === null
    ? await settled
    : await Promise.race([settled, abort.promise])
  abort?.cleanup()
  await handle.close()
  if (outcome === 'aborted') {
    context?.checkAborted()
    throw new SidegresError('ABORTED', 'The seed hook was aborted')
  }
  if (!outcome.ok)
    throw outcome.error
  return outcome.value
}

/** Hook SQL runs in a transaction the caller owns: refuse BEGIN/COMMIT/ROLLBACK/SAVEPOINT before running anything. */
export async function assertNoTransactionBoundary(statement: string, error: (head: string) => SidegresError): Promise<void> {
  for await (const item of readScript([statement])) {
    if (isTransactionBoundary(item.sql))
      throw error(item.sql.slice(0, 40))
  }
}
