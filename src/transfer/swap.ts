import type { Database, PGliteInstance } from '../database/index.ts'
import type { Logger } from '../logger.ts'
import type { BuiltDatabase } from './archive/index.ts'
import type { OperationContext, TransferConnections, TransferServiceOptions } from './TransferService.ts'
import { rename } from 'node:fs/promises'
import { createPGlite, disposeEngine } from '../database/index.ts'
import { describeError, EngineDisposalError, SidegresError } from '../errors.ts'
import { discardSwap, readPgMajor, swapPaths, verifyLiveSwap, verifyStagedSwap } from '../home/index.ts'
import { prepareReplacementPolicy } from './tempInstance.ts'

export type SwapStep = 'connections-closed' | 'old-closed' | 'renamed-old' | 'renamed-new' | 'opened' | 'previous-removed'

export interface SwapOptions {
  database: Database
  /** Live data directory, or `memory://` (then `built` must be a memory build). */
  dataDir: string
  connections: TransferConnections | null
  built: BuiltDatabase
  options: TransferServiceOptions
  context: OperationContext
  logger: Logger
  /** Code for a failure that is not already a `SidegresError`, e.g. `IMPORT_FAILED`. */
  failureCode: string
  /** Test hook, called after each step; a throw counts as a failure at that step. */
  onStep?: (step: SwapStep) => void
  /** Test hook for file-system failures. */
  rename?: (from: string, to: string) => Promise<void>
}

function failure(code: string, error: unknown) {
  if (error instanceof SidegresError) {
    return error
  }
  return new SidegresError(code, `Replacing the database failed: ${describeError(error)}. The previous data is still in place.`, { cause: error })
}

function closeConnections(options: SwapOptions) {
  const count = options.connections?.terminateForSwap() ?? 0
  if (count > 0) {
    options.logger.info(`Closed ${count} connection(s) for the data swap; clients reconnect to the new data`)
  }
  options.onStep?.('connections-closed')
}

export function assertReplacementAvailable(database: Database, code: string) {
  if (!database.hasInstance) {
    throw new SidegresError(code, 'An earlier data swap could not reopen the database. Restart Sidegres before replacing data again.', {
      details: { restartRequired: true },
    })
  }
}

/** The old in-memory data cannot come back once its instance is closed: after that the build is installed regardless. */
async function swapMemory(options: SwapOptions, staged: PGliteInstance) {
  const { database, context } = options
  const { autoCreateExtension, extensions, synchronousCommit } = options.options
  let instance = staged
  try {
    context.checkAborted()
    if (autoCreateExtension) {
      await staged.pglite.exec('CHECKPOINT')
      const loadDataDir = await staged.pglite.dumpDataDir('gzip')
      await staged.pglite.close()
      context.checkAborted()
      instance = await createPGlite({
        loadDataDir,
        extensions,
        synchronousCommit,
        autoCreateExtension,
      })
    }
    await prepareReplacementPolicy(instance, autoCreateExtension)
    context.checkAborted()
    closeConnections(options)
  }
  catch (error) {
    await disposeEngine(instance.pglite, error)
    throw failure(options.failureCode, error)
  }
  try {
    await database.replaceInstance(async () => instance)
  }
  catch (error) {
    await disposeEngine(instance.pglite, error)
    throw failure(options.failureCode, error)
  }
  options.onStep?.('opened')
}

/**
 * Replaces the live data with a verified build, in the same `Database` object. Caller holds the lock as `transfer`.
 * `data/` is always either the complete old or the verified new directory: renames only. Any failure before the new
 * instance is open puts the old directory back and reopens it before returning, so the lock is never released without an
 * instance. The abort signal is honoured only before connections are closed.
 */
export async function swapDataDir(options: SwapOptions): Promise<void> {
  const { database, built, context, logger } = options
  const move = options.rename ?? rename
  if (built.kind === 'memory') {
    await swapMemory(options, built.instance)
    return
  }

  const paths = swapPaths(options.dataDir)
  if (built.path !== paths.next) {
    throw new SidegresError('INTERNAL_ERROR', `Swap expects the build in ${paths.next}, got ${built.path}`)
  }
  const open = async () => {
    // Never let PGlite initialise a missing directory: that would serve an empty database.
    if (await readPgMajor(paths.data) === null) {
      throw new SidegresError(options.failureCode, `${paths.data} is missing or not a data directory; refusing to open it`)
    }
    return createPGlite({
      dataDir: paths.data,
      extensions: options.options.extensions,
      synchronousCommit: options.options.synchronousCommit,
      autoCreateExtension: options.options.autoCreateExtension,
    })
  }
  await verifyStagedSwap(paths.data)
  try {
    context.checkAborted()
  }
  catch (error) {
    await discardSwap(paths.data).catch(() => {})
    throw failure(options.failureCode, error)
  }

  let renamedOld = false
  let renamedNew = false
  try {
    closeConnections(options)
    await database.replaceInstance(async () => {
      options.onStep?.('old-closed')
      await move(paths.data, paths.previous)
      renamedOld = true
      options.onStep?.('renamed-old')
      await move(paths.next, paths.data)
      renamedNew = true
      options.onStep?.('renamed-new')
      await verifyLiveSwap(paths.data)
      const instance = await open()
      try {
        await instance.pglite.exec('CHECKPOINT')
        await instance.pglite.syncToFs()
      }
      catch (error) {
        await disposeEngine(instance.pglite, error, paths.data)
        throw error
      }
      return instance
    })
  }
  catch (error) {
    if (error instanceof EngineDisposalError) {
      throw error
    }
    logger.error(`Data swap failed, restoring the previous data: ${describeError(error)}`)
    try {
      // The owned workspace records the previous directory until rollback finishes.
      if (renamedNew) {
        await move(paths.data, paths.next)
      }
      if (renamedOld) {
        await move(paths.previous, paths.data)
      }
      if (!database.hasInstance) {
        await database.replaceInstance(open)
      }
      await discardSwap(paths.data)
    }
    catch (rollbackError) {
      if (rollbackError instanceof EngineDisposalError) {
        throw rollbackError
      }
      logger.error(`Restoring the previous data failed; restart the server to recover it from ${paths.previous}: ${describeError(rollbackError)}`)
      throw new SidegresError(options.failureCode, `Replacing the database failed and the previous data could not be reopened. Restart sidegres; a restart keeps a complete database (old or new).`, {
        cause: error,
        details: { rollbackFailed: true },
      })
    }
    throw failure(options.failureCode, error)
  }
  options.onStep?.('opened')

  try {
    await discardSwap(paths.data, true)
    options.onStep?.('previous-removed')
  }
  catch (error) {
    // The swap is complete; the next start removes the leftover.
    logger.warn(`Could not clean ${paths.work}: ${describeError(error)}`)
  }
}
