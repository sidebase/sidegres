import type { Logger } from '../logger.ts'
import type { OperationContext } from '../transfer/index.ts'
import type { ProgressCallback } from '../transfer/types.ts'
import type { DumpMethod, DumpOld, DumpOldResult, InstallOld, UpgradeMethod, UpgradeResult, UpgradeSource } from './types.ts'
import { cp, mkdir, rename, stat } from 'node:fs/promises'
import process from 'node:process'
import { z } from 'zod'
import { MEMORY_DATA_DIR } from '../defaults.ts'
import { EngineDisposalError, SidegresError } from '../errors.ts'
import { acquireDataDir, acquireHome, errorCode, readPgMajor, recordUpgradeBackup, recoverSwap, recoverUpgrade, removeLegacyLock, upgradePaths } from '../home/index.ts'
import { silentLogger } from '../logger.ts'
import { withTempInstance } from '../transfer/index.ts'
import { applySql, errorMessage } from '../transfer/sql/apply.ts'
import { progressUpdate } from '../transfer/types.ts'
import { TOOL_VERSION } from '../version.ts'
import { tableInventory } from './children/tableInventory.mjs'
import { installOld as defaultInstallOld } from './install.ts'
import { UPGRADE_METHODS } from './methods/index.ts'
import { packageEntry } from './paths.ts'
import { dumpOldResultSchema } from './types.ts'
import { UPGRADE_VERSIONS } from './versions.ts'

export { upgradeBackupDataPath as backupPath } from '../home/paths.ts'

export type UpgradeStep = 'staged' | 'renamed-old' | 'renamed-new'

/** Resolved locations (`resolveServerDirs`) and the Postgres major of the bundled PGlite (`PG_MAJOR`). */
export interface UpgradeHome {
  homeDir: string
  dataDir: string
  pgMajor: string
}

export interface UpgradeOptions {
  /** Exact old PGlite version, required for a major missing from the version table. */
  fromPglite?: string
  /** Extensions the restored database needs (as configured for the server). */
  extensions?: string[]
  syncCommit?: boolean
  logger?: Logger
  onProgress?: ProgressCallback
  signal?: AbortSignal
  installOld?: InstallOld
  /** Replaces the method's preflight and dump (tests). */
  dumpOld?: DumpOld
  methods?: Partial<Record<DumpMethod, UpgradeMethod>>
  now?: () => Date
  /** Test hook for interruption at a publish boundary. */
  onStep?: (step: UpgradeStep) => void
}

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/

/** Old PGlite and dump method for a source major: the version table, or `--from-pglite`. */
export function resolveUpgradeSource(major: string, fromPglite?: string): UpgradeSource {
  const known = Object.hasOwn(UPGRADE_VERSIONS, major)
    ? UPGRADE_VERSIONS[major]
    : undefined
  if (fromPglite !== undefined && !EXACT_VERSION.test(fromPglite)) {
    throw new SidegresError('USAGE', `--from-pglite needs an exact version such as 0.2.13, got "${fromPglite}"`)
  }
  const pglite = fromPglite ?? known?.pglite
  if (pglite === undefined) {
    const supported = Object.keys(UPGRADE_VERSIONS)
    throw new SidegresError('UPGRADE_UNSUPPORTED', `No known PGlite version reads Postgres ${major} data directories (supported: ${supported.join(', ')}). Pass --from-pglite <version> with the PGlite version that created it.`, {
      details: {
        major,
        supported,
      },
    })
  }
  const tools = known?.tools ?? null
  return {
    major,
    pglite,
    tools,
    method: tools === null
      ? 'server'
      : 'wasm',
  }
}

function upgradeFailed(message: string, error: unknown, details?: Record<string, unknown>) {
  return new SidegresError('UPGRADE_FAILED', `${message}: ${errorMessage(error)}`, { cause: error, details })
}

/** Set on `UPGRADE_FAILED` raised before the data directory moved; its message already says nothing was changed. */
const unchangedDetails = z.object({
  unchanged: z.literal(true),
})

/** Errors before the data directory is moved: keep codes meant for the user, everything else is `UPGRADE_FAILED`. */
function beforeMoveError(error: unknown) {
  if (error instanceof SidegresError && ['ABORTED', 'USAGE'].includes(error.code)) {
    return error
  }
  if (error instanceof SidegresError && error.code === 'UPGRADE_FAILED' && unchangedDetails.safeParse(error.details).success) {
    return error
  }
  return upgradeFailed('Upgrade failed, nothing was changed', error, { unchanged: true })
}

async function assertDumpWritten(dumpFile: string) {
  try {
    const info = await stat(dumpFile)
    if (info.isFile() && info.size > 0) {
      return
    }
  }
  catch {}
  throw new SidegresError('UPGRADE_FAILED', `The old database was not dumped (${dumpFile} is missing or empty); nothing was changed`, {
    details: { dumpFile, unchanged: true },
  })
}

function operationContext(signal: AbortSignal, onProgress: ProgressCallback | undefined, startedAt: number): OperationContext {
  return {
    signal,
    progress: (phase, done, total, detail) => onProgress?.(progressUpdate(phase, done, total, detail)),
    checkAborted: () => {
      if (signal.aborted) {
        throw new SidegresError('ABORTED', 'The upgrade was aborted')
      }
    },
    elapsedMs: () => Math.max(0, Date.now() - startedAt),
  }
}

interface RestoreOptions {
  dumpFile: string
  dataDir: string
  pgMajor: string
  extensions: string[]
  synchronousCommit: boolean
  context: OperationContext
  logger: Logger
}

/** Builds a new data directory from the dump; failing settings from the dump preamble are skipped with a warning. */
async function restore(options: RestoreOptions) {
  const { dumpFile, dataDir, pgMajor, extensions, synchronousCommit, context, logger } = options
  const counts = await withTempInstance({ dataDir, extensions, synchronousCommit }, async (instance) => {
    try {
      const { statementCount, skippedCount } = await applySql(instance.pglite, dumpFile, {
        context,
        tolerateSet: true,
        onSkipped: (statement, error) => {
          logger.warn(`Skipped setting from the dump (line ${statement.line}): ${statement.sql.slice(0, 200)} (${errorMessage(error)})`)
        },
      })
      context.progress('verify')
      return {
        statementCount,
        skippedCount,
        ...await tableInventory(instance.pglite),
      }
    }
    finally {
      await instance.pglite.exec(instance.sessionResetSql)
    }
  })
  if (await readPgMajor(dataDir) !== pgMajor) {
    throw new SidegresError('UPGRADE_FAILED', `The restored data directory ${dataDir} has no Postgres ${pgMajor} PG_VERSION`)
  }
  return counts
}

/** Recovery leaves a workspace it cannot prove it owns; never reuse or clean that. */
async function createWorkspace(dataDir: string, work: string) {
  try {
    await mkdir(work, { mode: 0o700 })
  }
  catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error
    }
    throw new SidegresError('UPGRADE_FAILED', `The upgrade workspace ${work} already exists and is not owned by Sidegres. Inspect and remove it, then retry. Nothing was changed.`, {
      cause: error,
      details: { dataDir, work, unchanged: true },
    })
  }
}

async function runLocked(dataDir: string, pgMajor: string, options: UpgradeOptions, context: OperationContext, logger: Logger): Promise<UpgradeResult> {
  const { signal } = context
  const { pendingPrevious } = await recoverSwap(dataDir, logger)
  if (pendingPrevious !== undefined) {
    throw new SidegresError('UPGRADE_FAILED', `An interrupted swap left databases at ${dataDir} and ${pendingPrevious}. Open the live database with its matching Sidegres version to finish recovery before upgrading.`, {
      details: { dataDir, previous: pendingPrevious, unchanged: true },
    })
  }
  await removeLegacyLock(dataDir, { logger })
  const major = await readPgMajor(dataDir)
  if (major === null) {
    throw new SidegresError('UPGRADE_NOT_NEEDED', `${dataDir} holds no database; nothing to upgrade`, {
      details: { dataDir },
    })
  }
  if (major === pgMajor) {
    throw new SidegresError('UPGRADE_NOT_NEEDED', `${dataDir} already uses Postgres ${pgMajor}; nothing to upgrade`, {
      details: { dataDir, major },
    })
  }
  const source = resolveUpgradeSource(major, options.fromPglite)
  const method = options.methods?.[source.method] ?? UPGRADE_METHODS[source.method]
  logger.info(`Upgrading ${dataDir} from Postgres ${major} to ${pgMajor} (reading it with PGlite ${source.pglite})`)

  const { work, staged, install: installDir, source: sourceDir, dump: dumpFile } = upgradePaths(dataDir)
  await createWorkspace(dataDir, work)
  let backupDir: string | undefined
  try {
    let dumped: DumpOldResult
    try {
      backupDir = await recordUpgradeBackup(dataDir, major, options.now?.() ?? new Date())
      if (options.dumpOld === undefined) {
        await method.preflight?.(source, logger, signal)
      }
      context.checkAborted()
      const packages = method.packages(source)
      context.progress('install', undefined, undefined, packages.join(' '))
      await (options.installOld ?? defaultInstallOld)({ installDir, packages, logger, signal })
      context.checkAborted()
      context.progress('copy')
      await cp(dataDir, sourceDir, { recursive: true })
      context.progress('dump')
      const result = await (options.dumpOld ?? method.dump)({
        source,
        installDir,
        dataDir: sourceDir,
        dumpFile,
        tempDir: work,
        packageEntry: packageEntry(),
        logger,
        signal,
      })
      await assertDumpWritten(dumpFile)
      dumped = dumpOldResultSchema.parse(result)
      context.checkAborted()
    }
    catch (error) {
      throw beforeMoveError(error)
    }

    let restored: Awaited<ReturnType<typeof restore>>
    try {
      context.progress('restore')
      restored = await restore({
        dumpFile,
        dataDir: staged,
        pgMajor,
        extensions: options.extensions ?? [],
        synchronousCommit: options.syncCommit ?? true,
        context,
        logger,
      })
      if (dumped.tableDigest !== restored.tableDigest || dumped.tableCount !== restored.tableCount || dumped.rowCount !== restored.rowCount) {
        throw new Error(`The restored table inventory differs from the source (${restored.tableCount} tables and ${restored.rowCount} rows restored, ${dumped.tableCount} tables and ${dumped.rowCount} rows expected)`)
      }
      context.checkAborted()
    }
    catch (error) {
      if (error instanceof EngineDisposalError) {
        throw error
      }
      const what = signal.aborted || (error instanceof SidegresError && error.code === 'ABORTED')
        ? 'The upgrade was aborted during the restore'
        : 'Restoring the dump failed'
      throw upgradeFailed(`${what}; the original data directory is still in place`, error, { dataDir, unchanged: true })
    }

    options.onStep?.('staged')
    context.checkAborted()
    try {
      await rename(dataDir, backupDir)
      options.onStep?.('renamed-old')
      await rename(staged, dataDir)
    }
    catch (error) {
      throw upgradeFailed('Publishing the restored database failed', error, { dataDir, backupDir })
    }
    options.onStep?.('renamed-new')
    await recoverUpgrade(dataDir, logger).catch((error: unknown) => {
      logger.warn(`Could not remove the upgrade work directory ${work}: ${errorMessage(error)}`)
    })

    const { tableCount: sourceTableCount, rowCount: sourceRowCount } = dumped
    const before = ` (Postgres ${major}: ${sourceTableCount} tables, ${sourceRowCount} rows)`
    logger.info(`Postgres ${pgMajor}: ${restored.tableCount} tables, ${restored.rowCount} rows${before}`)
    logger.info(`Backup of the original data directory: ${backupDir}. Delete it once the upgraded database is verified.`)
    return {
      fromMajor: major,
      toMajor: pgMajor,
      source,
      dataDir,
      backupDir,
      sourceTableCount,
      sourceRowCount,
      tableCount: restored.tableCount,
      rowCount: restored.rowCount,
      statementCount: restored.statementCount,
      skippedSettings: restored.skippedCount,
      durationMs: context.elapsedMs(),
    }
  }
  catch (error) {
    if (error instanceof EngineDisposalError) {
      throw error
    }
    try {
      await recoverUpgrade(dataDir, logger)
    }
    catch (recoveryError) {
      throw upgradeFailed(`${errorMessage(error)}. Recovering the upgrade work directory failed`, recoveryError, { dataDir, backupDir })
    }
    throw error
  }
}

/** Restores into a separate directory before publishing it with the home and data locks held. */
export async function runUpgrade(target: UpgradeHome, options: UpgradeOptions = {}): Promise<UpgradeResult> {
  const logger = options.logger ?? silentLogger
  const startedAt = Date.now()
  const signal = options.signal ?? new AbortController().signal
  const context = operationContext(signal, options.onProgress, startedAt)
  const { homeDir, pgMajor } = target
  if (target.dataDir === MEMORY_DATA_DIR) {
    throw new SidegresError('USAGE', 'An in-memory database has no data directory to upgrade')
  }
  const home = await acquireHome(homeDir, {
    pid: process.pid,
    mode: 'offline',
    port: null,
    hosts: [],
    controlSocket: null,
    startedAt: new Date().toISOString(),
    toolVersion: TOOL_VERSION,
    pgMajor,
  })
  try {
    const data = await acquireDataDir(target.dataDir, home)
    let release = true
    try {
      return await runLocked(data.dataDir, pgMajor, options, context, logger)
    }
    catch (error) {
      release = !(error instanceof EngineDisposalError)
      throw error
    }
    finally {
      if (release) {
        await data.release()
      }
    }
  }
  finally {
    await home.release()
  }
}
