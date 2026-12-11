import type { CreatePGliteOptions, DatabaseOptions, EngineExitKind, PGliteLike } from './database/index.ts'
import type { HomeLock } from './home/index.ts'
import type { Logger } from './logger.ts'
import { stat } from 'node:fs/promises'
import { join } from 'pathe'
import { createPGlite, Database, DISK_FULL_SQLSTATE, disposeEngine, lowDiskSpace, PG_MAJOR, wrapInjected } from './database/index.ts'
import { MEMORY_DATA_DIR } from './defaults.ts'
import { asDiskFull, asPermissionDenied, DATA_DIR_DAMAGED_ERROR_CODE, describeError, EngineDisposalError, isEngineAbort, SidegresError } from './errors.ts'
import { acquireDataDir, checkPgMajor, discardSwap, mkdirPrivateLeaf, readPgMajor, recoverSwap, removeLegacyLock } from './home/index.ts'

interface StorageOptions extends Pick<CreatePGliteOptions, 'extensions' | 'synchronousCommit' | 'autoCreateExtension'> {
  dataDir: string
  expectedDataDir?: string
  home: HomeLock
  logger: Logger
  database: DatabaseOptions
  requireData?: boolean
  factory?: (dataDir: string) => Promise<PGliteLike>
  onEngineExit?: (error: SidegresError, kind: EngineExitKind) => void
  onStackOverflows?: () => void
}

/** Acquires and releases a disk lease around the engine's entire lifetime. */
export async function openStorage(options: StorageOptions) {
  const { home, logger, factory } = options
  const lease = options.dataDir === MEMORY_DATA_DIR
    ? null
    : await acquireDataDir(options.dataDir, home)
  const dataDir = lease?.dataDir ?? options.dataDir
  let pendingPrevious: string | undefined
  try {
    if (options.expectedDataDir !== undefined && dataDir !== options.expectedDataDir) {
      throw new SidegresError('TARGET_MISMATCH', `The database path changed from ${options.expectedDataDir} to ${dataDir}. Check the destination and retry.`)
    }
    if (lease) {
      pendingPrevious = (await recoverSwap(dataDir, logger)).pendingPrevious
      await removeLegacyLock(dataDir, { logger })
      const major = factory === undefined
        ? await checkPgMajor(dataDir, PG_MAJOR)
        : await readPgMajor(dataDir)
      if (options.requireData && major === null) {
        throw new SidegresError('NOT_RUNNING', `No server is running and ${dataDir} holds no database`, {
          details: { dataDir },
        })
      }
      if (major === null) {
        await mkdirPrivateLeaf(dataDir)
      }
    }

    if (pendingPrevious !== undefined && factory !== undefined) {
      throw new SidegresError('IMPORT_FAILED', 'The bundled PGlite engine is required to verify the result of an interrupted swap.')
    }
    const instance = factory === undefined
      ? await createPGlite({
          dataDir,
          extensions: options.extensions,
          synchronousCommit: options.synchronousCommit,
          autoCreateExtension: options.autoCreateExtension,
          logger,
        })
      : await wrapInjected(await factory(dataDir), logger)
    if (pendingPrevious !== undefined && !('injected' in instance)) {
      try {
        await instance.pglite.exec('CHECKPOINT')
        await instance.pglite.syncToFs()
      }
      catch (error) {
        await disposeEngine(instance.pglite, error, dataDir)
        throw error
      }
      await discardSwap(dataDir, true).catch((error: unknown) => {
        logger.warn(`Could not finish recovery of ${dataDir}: ${describeError(error)}`)
      })
    }
    const database = new Database(instance, {
      options: options.database,
      logger,
      ...(lease === null
        ? {}
        : {
            explainExit: () => {
              const disk = lowDiskSpace(dataDir)
              return disk === null
                ? null
                : { text: disk, sqlState: DISK_FULL_SQLSTATE }
            },
          }),
      ...(options.onEngineExit === undefined
        ? {}
        : { onEngineExit: options.onEngineExit }),
      ...(options.onStackOverflows === undefined
        ? {}
        : { onStackOverflows: options.onStackOverflows }),
    })
    let closing: Promise<void> | undefined
    async function close() {
      await database.flushWal().finally(() => database.close())
      await lease?.release()
    }
    return {
      instance,
      database,
      dataDir,
      close: () => closing ??= close(),
    }
  }
  catch (error) {
    if (!(error instanceof EngineDisposalError)) {
      await lease?.release()
    }
    if (pendingPrevious !== undefined) {
      const recovery = `Could not verify ${dataDir} after an interrupted swap. The previous database remains at ${pendingPrevious}.`
      if (error instanceof EngineDisposalError) {
        logger.error(recovery)
      }
      else {
        throw new SidegresError('IMPORT_FAILED', `${recovery} ${describeError(error)}`, {
          cause: error,
          details: { dataDir, previous: pendingPrevious },
        })
      }
    }
    const mapped = asDiskFull(error, `while opening ${dataDir}`) ?? asPermissionDenied(error)
    if (mapped !== null) {
      throw mapped
    }
    if (lease && factory === undefined && isEngineAbort(error)) {
      const control = await stat(join(dataDir, 'global', 'pg_control')).then(() => true, () => false)
      // The engine could not close either: an embedding process must not reopen the directory.
      const restart = error instanceof EngineDisposalError
        ? ' Restart the process before opening the database again.'
        : ''
      throw new SidegresError(DATA_DIR_DAMAGED_ERROR_CODE, `The data directory ${dataDir} is damaged or unreadable${control
        ? ''
        : ' (global/pg_control is missing)'}: PGlite stopped while opening it. Move it aside (keep it for recovery), then start again: a new database is created and \`sidegres snapshot restore <name>\` brings back a snapshot. Or start with another --dir.${restart}`, {
        cause: error,
        details: { dataDir, pgControlMissing: !control },
      })
    }
    if (error instanceof SidegresError) {
      throw error
    }
    throw new SidegresError('PGLITE_START_FAILED', `PGlite could not open ${dataDir}: ${describeError(error)}`, { cause: error })
  }
}
