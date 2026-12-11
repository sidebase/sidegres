import type { PGlite } from '@electric-sql/pglite'
import type { Database } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { OperationContext } from '../transfer/index.ts'
import type { SeedDb, SeedImportOptions, SeedSqlOptions } from './define.ts'
import type { HookDbHandle } from './sql.ts'
import { isAbsolute, resolve } from 'pathe'
import { SidegresError } from '../errors.ts'
import { applySql, assertReadable } from '../transfer/index.ts'
import { assertNoTransactionBoundary, inSeedSavepoint, inSeedTransaction, serialQueue, withHookDb } from './sql.ts'

/**
 * - `transaction`: calls run inside the transaction of `inLiveTransaction` (refresh).
 * - `readOnly`: `import` fails, `exec`/`query` run read-only (isStale, verify).
 */
export type LiveDbMode = 'transaction' | 'readOnly'

export interface LiveDbOptions {
  database: Database
  context: OperationContext
  dir: string
  logger: Logger
  mode: LiveDbMode
}

function refreshError(message: string, details: Record<string, unknown> = {}) {
  return new SidegresError('SEED_FAILED', message, {
    details: { phase: 'refresh', ...details },
  })
}

/** The service owns the hook transaction: SQL that would end it (or start another) is refused before it runs. */
function assertNoTransactionControl(statement: string, mode: LiveDbMode): Promise<void> {
  return assertNoTransactionBoundary(statement, head => mode === 'transaction'
    ? refreshError(`Seed refresh SQL must not control the transaction (${head}); refresh runs in one transaction already`)
    : new SidegresError('USAGE', `Seed verify and isStale SQL must not control the transaction (${head}); they run in one read-only transaction already`))
}

function openLiveDb(options: LiveDbOptions): HookDbHandle {
  const { database, context, dir, logger, mode } = options
  const queue = serialQueue()

  function step<T>(fn: () => Promise<T>): Promise<T> {
    return queue(async () => {
      context.checkAborted()
      let result: T
      try {
        result = await fn()
      }
      catch (error) {
        await database.resetSession().catch((resetError: unknown) => {
          logger.warn('Seed: could not reset the session after an earlier failure:', resetError)
        })
        throw error
      }
      await database.resetSession()
      return result
    })
  }

  async function sql<T>(statement: string, sqlOptions: SeedSqlOptions, fn: (pglite: PGlite) => Promise<T>): Promise<T> {
    if (mode === 'transaction' && sqlOptions.readOnly === true)
      throw new SidegresError('USAGE', 'readOnly is not available in refresh')
    // Inside the step: an earlier queued call must not be overtaken while the SQL is checked.
    return step(async () => {
      await assertNoTransactionControl(statement, mode)
      return database.withInstance(pglite => mode === 'transaction'
        ? inSeedSavepoint(pglite, sqlOptions.settings, () => fn(pglite))
        : inSeedTransaction(pglite, { ...sqlOptions, readOnly: true }, () => fn(pglite)))
    })
  }

  const db: SeedDb = {
    url: null,
    async import(file: string, importOptions: SeedImportOptions = {}) {
      if (mode === 'readOnly')
        throw new SidegresError('USAGE', `Seed verify and isStale are read-only; they cannot import ${file}`)
      if (importOptions.mode === 'replace')
        throw refreshError(`Seed refresh cannot use mode "replace" (${file}) on the live database`, { file })
      const path = isAbsolute(file)
        ? file
        : resolve(dir, file)
      await step(async () => {
        await assertReadable(path)
        context.progress('refresh', undefined, undefined, file)
        await database.withInstance(pglite => inSeedSavepoint(pglite, {}, () => applySql(pglite, path, { context, settings: importOptions.settings, outerTransaction: true })))
      })
    },
    async exec(statement: string, sqlOptions: SeedSqlOptions = {}) {
      await sql(statement, sqlOptions, async (pglite) => {
        await pglite.exec(statement)
      })
    },
    async query<T = Record<string, unknown>>(statement: string, params?: unknown[], sqlOptions: SeedSqlOptions = {}) {
      return sql(statement, sqlOptions, async pglite => (await pglite.query<T>(statement, params)).rows)
    },
  }
  return {
    db,
    close: () => queue.close(() => mode === 'transaction'
      ? refreshError('Seed refresh already finished; a db call after it was refused')
      : new SidegresError('USAGE', 'Seed verify or isStale already finished; a db call after it was refused')),
  }
}

/** Runs isStale or verify with a read-only `SeedDb` on the live database. Call only while holding the lock as `transfer` owner. */
export function withReadOnlyDb<T>(options: Omit<LiveDbOptions, 'mode'>, fn: (db: SeedDb) => Promise<T>): Promise<T> {
  return withHookDb(() => openLiveDb({ ...options, mode: 'readOnly' }), fn, options.context)
}

/**
 * Runs `fn` with a `transaction` mode `SeedDb` in one transaction. Once `fn` settles, later calls are refused and the
 * calls already made finish; then it commits when `fn` resolved, rolls back otherwise.
 */
export async function inLiveTransaction<T>(options: Omit<LiveDbOptions, 'mode'>, fn: (db: SeedDb) => Promise<T>): Promise<T> {
  const { database, context, logger } = options
  await database.withInstance(pglite => pglite.exec('BEGIN'))
  try {
    const value = await withHookDb(() => openLiveDb({ ...options, mode: 'transaction' }), fn, context)
    context.checkAborted()
    await database.withInstance(pglite => pglite.exec('COMMIT'))
    return value
  }
  catch (error) {
    await database.withInstance(async (pglite) => {
      if (pglite.isInTransaction())
        await pglite.exec('ROLLBACK')
    }).catch((rollbackError: unknown) => {
      logger.warn('Seed: could not roll back the refresh:', rollbackError)
    })
    throw error
  }
  finally {
    await database.resetSession().catch((resetError: unknown) => {
      logger.warn('Seed: could not reset the session after the refresh:', resetError)
    })
  }
}
