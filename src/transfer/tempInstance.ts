import type { CreatePGliteOptions, PGliteInstance } from '../database/index.ts'
import type { BuiltDatabase } from './archive/index.ts'
import type { OperationContext, TransferServiceOptions } from './TransferService.ts'
import { createPGlite, disposeEngine, reconcileAutoCreateExtension } from '../database/index.ts'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { asDiskFull, EngineDisposalError, SidegresError } from '../errors.ts'
import { beginSwap, discardSwap, mkdirPrivateLeaf, readPgMajor } from '../home/index.ts'
import { countRows, countTables } from './counts.ts'

/** `dataDir` unset or `memory://` = in memory. */
export type TempInstanceSource = CreatePGliteOptions

/** The one way to open a temporary PGlite: it is always closed afterwards, also when `fn` throws. */
export async function withTempInstance<T>(source: TempInstanceSource, fn: (instance: PGliteInstance) => Promise<T>): Promise<T> {
  if (source.dataDir !== undefined && source.dataDir !== MEMORY_DATA_DIR) {
    await mkdirPrivateLeaf(source.dataDir)
  }
  const instance = await createPGlite(source)
  try {
    return await fn(instance)
  }
  finally {
    await disposeEngine(instance.pglite, undefined, source.dataDir === MEMORY_DATA_DIR
      ? undefined
      : source.dataDir)
  }
}

export async function buildStagedDatabase<T>(dataDir: string, build: (path: string) => Promise<T>) {
  const { next } = await beginSwap(dataDir)
  try {
    return await build(next)
  }
  catch (error) {
    // A staged engine that could not close on a full disk is never used again: its files can go.
    const full = asDiskFull(error, `while building the new database in ${next}; the live data is unchanged`)
    if (full !== null || !(error instanceof EngineDisposalError)) {
      await discardSwap(dataDir).catch(() => {})
    }
    throw full ?? error
  }
}

/** Reconcile the catalog after replay and before publishing a live replacement. */
export async function prepareReplacementPolicy(instance: PGliteInstance, enabled: boolean | undefined) {
  if (enabled !== undefined) {
    await reconcileAutoCreateExtension(instance, enabled)
  }
}

export interface BuildReplacementOptions {
  /** Live data directory or `memory://`. */
  dataDir: string
  options: Pick<TransferServiceOptions, 'extensions' | 'synchronousCommit' | 'autoCreateExtension'>
  context: OperationContext
  /** A function when the size is only known after `build`. */
  sizeBytes: number | (() => number)
  /** Error code when the staged directory has no PG_VERSION. */
  failureCode: string
  /** Names the source in that error. */
  source: string
}

/**
 * Runs `build` on a new database (staged directory, closed afterwards; or memory, left open), then reconciles the catalog
 * (disk) and counts. Staged data is discarded on failure.
 */
export async function buildReplacement<R>(options: BuildReplacementOptions, build: (instance: PGliteInstance) => Promise<R>): Promise<{ built: BuiltDatabase, result: R }> {
  const { dataDir, context } = options
  const size = () => typeof options.sizeBytes === 'function'
    ? options.sizeBytes()
    : options.sizeBytes
  const { extensions, synchronousCommit, autoCreateExtension } = options.options
  if (dataDir === MEMORY_DATA_DIR) {
    const instance = await createPGlite({ extensions, synchronousCommit })
    try {
      const result = await build(instance)
      context.checkAborted()
      const built: BuiltDatabase = {
        kind: 'memory',
        instance,
        sizeBytes: size(),
        tableCount: await countTables(instance.pglite),
        rowCount: await countRows(instance.pglite),
      }
      return { built, result }
    }
    catch (error) {
      await instance.pglite.close()
      throw error
    }
  }
  return buildStagedDatabase(dataDir, async (path) => {
    const { result, tableCount, rowCount } = await withTempInstance({ dataDir: path, extensions, synchronousCommit }, async (instance) => {
      const result = await build(instance)
      context.checkAborted()
      await prepareReplacementPolicy(instance, autoCreateExtension)
      return {
        result,
        tableCount: await countTables(instance.pglite),
        rowCount: await countRows(instance.pglite),
      }
    })
    if (await readPgMajor(path) === null) {
      throw new SidegresError(options.failureCode, `Building a database from ${options.source} in ${path} failed (no PG_VERSION)`, {
        details: { file: options.source },
      })
    }
    context.checkAborted()
    const built: BuiltDatabase = {
      kind: 'directory',
      path,
      sizeBytes: size(),
      tableCount,
      rowCount,
    }
    return { built, result }
  })
}
